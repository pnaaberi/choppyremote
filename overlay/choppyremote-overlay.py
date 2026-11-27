#!/usr/bin/env python3
"""Broadcast overlay: viewers' cursors and disappearing ink on the real screen.

Reads the broadcast relay's local overlay socket (newline-delimited JSON) and
draws, on top of the screen being shared, each viewer's cursor with their
name and the ink they draw, which fades after a few seconds. The window
takes no input: clicks and keys go to whatever is underneath.

It runs under XWayland (QT_QPA_PLATFORM=xcb) because a Wayland client
cannot keep itself above other windows or pass input through by itself.
Because the overlay is on the shared screen, viewers see it in the picture;
the relay tells their pages so they do not draw it a second time.

    choppyremote-overlay.py --socket /run/user/1000/choppyremote-broadcast/overlay.sock
    choppyremote-overlay.py --render-test out.png     draw sample events offscreen and save
"""

import argparse
import json
import sys
import time

from PyQt6.QtCore import QPointF, QRectF, Qt, QTimer
from PyQt6.QtGui import QColor, QFont, QFontMetricsF, QGuiApplication, QPainter, QPainterPath, QPen
from PyQt6.QtNetwork import QLocalSocket
from PyQt6.QtWidgets import QApplication, QWidget

INK_HOLD = 2.5  # seconds fully visible after the stroke ends
INK_FADE = 1.0
CURSOR_IDLE = 3.0  # then drawn faint
CURSOR_GONE = 15.0
INK_WIDTH = 3.0
# Never more drawing work than this, whatever arrives.
MAX_POINTS_PER_STROKE = 2000
MAX_STROKES = 64
STROKE_OPEN_SECONDS = 10.0
RECONNECT_MS = 2000
FRAME_MS = 33


def unit(value):
    return isinstance(value, (int, float)) and not isinstance(value, bool) and 0 <= value <= 1


class Overlay(QWidget):
    def __init__(self):
        super().__init__(
            None,
            Qt.WindowType.FramelessWindowHint
            | Qt.WindowType.WindowStaysOnTopHint
            | Qt.WindowType.Tool
            | Qt.WindowType.WindowTransparentForInput
            | Qt.WindowType.X11BypassWindowManagerHint,
        )
        self.setAttribute(Qt.WidgetAttribute.WA_TranslucentBackground)
        self.setAttribute(Qt.WidgetAttribute.WA_ShowWithoutActivating)
        self.setWindowTitle("ChoppyRemote broadcast overlay")
        self.cursors = {}  # viewer -> dict(name, colour, x, y, seen)
        self.strokes = {}  # (viewer, stroke) -> dict(colour, points, ended)
        self.interactive = True
        self.font = QFont()
        self.font.setPointSizeF(8.5)
        self.font.setBold(True)
        self.timer = QTimer(self)
        self.timer.setInterval(FRAME_MS)
        self.timer.timeout.connect(self.tick)

    # ----- events from the relay -----

    def handle(self, message):
        kind = message.get("type")
        if kind == "pointer" and isinstance(message.get("viewer"), str):
            viewer = message["viewer"]
            if message.get("x") is None:
                self.cursors.pop(viewer, None)
            elif unit(message.get("x")) and unit(message.get("y")):
                self.cursors[viewer] = {
                    "name": str(message.get("name", ""))[:40],
                    "colour": QColor(str(message.get("colour", "#ffffff"))),
                    "x": message["x"],
                    "y": message["y"],
                    "seen": time.monotonic(),
                }
        elif kind == "ink" and isinstance(message.get("viewer"), str):
            key = (message["viewer"], message.get("stroke"))
            if key not in self.strokes and len(self.strokes) >= MAX_STROKES:
                return
            stroke = self.strokes.setdefault(
                key,
                {"colour": QColor(str(message.get("colour", "#ffffff"))), "points": [], "ended": None, "started": time.monotonic()},
            )
            for point in message.get("points", [])[:64]:
                if len(stroke["points"]) >= MAX_POINTS_PER_STROKE:
                    break
                if isinstance(point, list) and len(point) == 2 and unit(point[0]) and unit(point[1]):
                    stroke["points"].append((point[0], point[1]))
            if message.get("end") is True:
                stroke["ended"] = time.monotonic()
        elif kind == "gone":
            viewer = message.get("viewer")
            self.cursors.pop(viewer, None)
            now = time.monotonic()
            for (owner, _), stroke in self.strokes.items():
                if owner == viewer and stroke["ended"] is None:
                    stroke["ended"] = now
        elif kind == "interactive":
            self.interactive = message.get("on") is True
            if not self.interactive:
                self.cursors.clear()
                self.strokes.clear()
        if not self.timer.isActive():
            self.timer.start()
        self.update()

    def tick(self):
        now = time.monotonic()
        for viewer in [v for v, c in self.cursors.items() if now - c["seen"] > CURSOR_GONE]:
            del self.cursors[viewer]
        for stroke in self.strokes.values():
            if stroke["ended"] is None and now - stroke["started"] > STROKE_OPEN_SECONDS:
                stroke["ended"] = now  # a stroke that never ends still fades
        for key in [k for k, s in self.strokes.items() if self.alpha(s, now) <= 0]:
            del self.strokes[key]
        if not self.cursors and not self.strokes:
            self.timer.stop()
        self.update()

    @staticmethod
    def alpha(stroke, now):
        if stroke["ended"] is None:
            return 1.0
        age = now - stroke["ended"] - INK_HOLD
        return 1.0 if age <= 0 else max(0.0, 1.0 - age / INK_FADE)

    # ----- drawing -----

    def paintEvent(self, _event):
        painter = QPainter(self)
        painter.setRenderHint(QPainter.RenderHint.Antialiasing)
        width, height = self.width(), self.height()
        now = time.monotonic()
        for stroke in self.strokes.values():
            points = stroke["points"]
            if not points:
                continue
            colour = QColor(stroke["colour"])
            colour.setAlphaF(self.alpha(stroke, now))
            path = QPainterPath(QPointF(points[0][0] * width, points[0][1] * height))
            for x, y in points[1:]:
                path.lineTo(x * width, y * height)
            shadow = QColor(0, 0, 0, int(140 * colour.alphaF()))
            painter.setPen(QPen(shadow, INK_WIDTH + 2, Qt.PenStyle.SolidLine, Qt.PenCapStyle.RoundCap, Qt.PenJoinStyle.RoundJoin))
            painter.drawPath(path)
            painter.setPen(QPen(colour, INK_WIDTH, Qt.PenStyle.SolidLine, Qt.PenCapStyle.RoundCap, Qt.PenJoinStyle.RoundJoin))
            painter.drawPath(path)
        metrics = QFontMetricsF(self.font)
        painter.setFont(self.font)
        for cursor in self.cursors.values():
            faint = now - cursor["seen"] > CURSOR_IDLE
            painter.setOpacity(0.3 if faint else 1.0)
            x, y = cursor["x"] * width, cursor["y"] * height
            painter.setPen(QPen(QColor(10, 11, 13), 2))
            painter.setBrush(cursor["colour"])
            painter.drawEllipse(QPointF(x, y), 5, 5)
            name = cursor["name"]
            if name:
                box = QRectF(x + 9, y - metrics.height() / 2 - 1, metrics.horizontalAdvance(name) + 8, metrics.height() + 2)
                painter.setPen(Qt.PenStyle.NoPen)
                painter.setBrush(QColor(10, 11, 13, 190))
                painter.drawRoundedRect(box, 3, 3)
                painter.setPen(cursor["colour"])
                painter.drawText(box, Qt.AlignmentFlag.AlignCenter, name)
        painter.end()


class Link:
    """The relay's overlay socket: reconnects, reads lines, places the window."""

    def __init__(self, overlay, path):
        self.overlay = overlay
        self.path = path
        self.socket = QLocalSocket()
        self.buffer = b""
        self.socket.readyRead.connect(self.read)
        self.socket.disconnected.connect(self.lost)
        self.socket.errorOccurred.connect(lambda _error: self.lost())
        self.retry = QTimer()
        self.retry.setSingleShot(True)
        self.retry.timeout.connect(self.connect)
        self.connect()

    def connect(self):
        self.buffer = b""
        self.socket.abort()
        self.socket.connectToServer(self.path)

    def lost(self):
        self.place(None)
        if not self.retry.isActive():
            self.retry.start(RECONNECT_MS)

    def read(self):
        self.buffer += bytes(self.socket.readAll())
        if len(self.buffer) > 1_000_000:
            self.socket.abort()
            return
        while b"\n" in self.buffer:
            line, self.buffer = self.buffer.split(b"\n", 1)
            try:
                message = json.loads(line)
            except ValueError:
                continue
            if not isinstance(message, dict):
                continue
            if message.get("type") == "surface":
                self.place(message.get("surface"))
            else:
                self.overlay.handle(message)

    def say(self, message):
        if self.socket.state() == QLocalSocket.LocalSocketState.ConnectedState:
            self.socket.write((json.dumps(message) + "\n").encode())

    def place(self, surface):
        """Cover the screen being shared, if it is a whole screen of this computer."""
        screen = find_screen(surface)
        if screen is None:
            self.overlay.hide()
            self.say({"type": "showing", "on": False})
            return
        self.overlay.setGeometry(screen.geometry())
        self.overlay.show()
        self.overlay.raise_()
        self.say({"type": "showing", "on": True})


def find_screen(surface):
    """The screen whose size in pixels is the shared picture's size."""
    if not isinstance(surface, dict) or surface.get("displaySurface") not in ("monitor", ""):
        return None
    width, height = surface.get("width"), surface.get("height")
    for screen in QGuiApplication.screens():
        geometry = screen.geometry()
        ratio = screen.devicePixelRatio()
        if (round(geometry.width() * ratio), round(geometry.height() * ratio)) == (width, height):
            return screen
    return None


def render_test(path):
    """Draw sample events offscreen and save the picture (used by the tests)."""
    overlay = Overlay()
    overlay.resize(640, 360)
    overlay.handle({"type": "pointer", "viewer": "v1", "name": "Ann", "colour": "#ff6b6b", "x": 0.5, "y": 0.5})
    overlay.handle({"type": "ink", "viewer": "v2", "name": "Bob", "colour": "#4cc9f0", "stroke": 1, "points": [[0.1, 0.2], [0.4, 0.3]], "end": True})
    image = overlay.grab().toImage()
    image.save(path)
    print(json.dumps({"saved": path, "cursors": len(overlay.cursors), "strokes": len(overlay.strokes)}))


def main():
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--socket", help="the relay's overlay socket")
    parser.add_argument("--render-test", metavar="PNG")
    args = parser.parse_args()
    app = QApplication(sys.argv)
    app.setQuitOnLastWindowClosed(False)
    if args.render_test:
        render_test(args.render_test)
        return 0
    if not args.socket:
        parser.error("--socket is required")
    overlay = Overlay()
    _link = Link(overlay, args.socket)
    return app.exec()


if __name__ == "__main__":
    sys.exit(main())
