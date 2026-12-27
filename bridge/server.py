# SPDX-License-Identifier: GPL-3.0-or-later
"""Local socket server.

Blender's API is only safe on the main thread. Connections are handled on
background threads, which queue jobs for a timer that runs on the main thread.

Protocol: one JSON object per line.
  request   {"id": 1, "method": "get_scene", "params": {...}}
  response  {"id": 1, "result": ...} or {"id": 1, "error": {"code", "message"}}
The first request on a connection must be "hello" with the session token.
"""

import atexit
import hmac
import json
import os
import queue
import secrets
import socket
import threading
import time
import traceback
from pathlib import Path

import bpy

from . import commands

PROTOCOL = 1
MAX_LINE = 16 * 1024 * 1024
HELLO_TIMEOUT = 5.0
IDLE_INTERVAL = 0.05

_bridge = None


def sessions_dir():
    # Not in AppData: the Microsoft Store build of Blender has a private copy
    # of that folder, which the app would not see.
    home = os.environ.get("BLENDERIZER_HOME") or Path.home() / ".blenderizer"
    return Path(home) / "sessions"


class Job:
    def __init__(self, connection, request_id, method, params):
        self.connection = connection
        self.request_id = request_id
        self.method = method
        self.params = params


class Connection:
    """One client. Reads on one thread and writes on another, so a slow client
    never blocks Blender's main thread."""

    def __init__(self, bridge, sock):
        self.bridge = bridge
        self.sock = sock
        self.closed = False
        self.outbox = queue.Queue()

    def start(self):
        threading.Thread(target=self._read, daemon=True).start()
        threading.Thread(target=self._write, daemon=True).start()

    def close(self):
        self.closed = True
        self.outbox.put(None)

    def reply(self, request_id, result):
        try:
            line = json.dumps({"id": request_id, "result": result}, allow_nan=False)
        except (TypeError, ValueError) as ex:
            self.fail(request_id, "internal", f"could not encode the result: {ex}")
            return
        self.outbox.put(line)

    def fail(self, request_id, code, message):
        self.outbox.put(json.dumps({"id": request_id, "error": {"code": code, "message": message}}))

    def _write(self):
        try:
            while (line := self.outbox.get()) is not None:
                self.sock.sendall(line.encode("utf-8") + b"\n")
        except OSError:
            pass
        finally:
            self.closed = True
            try:
                self.sock.shutdown(socket.SHUT_RDWR)
            except OSError:
                pass
            self.sock.close()
            self.bridge.forget(self)

    def _read(self):
        try:
            self.sock.settimeout(HELLO_TIMEOUT)
            with self.sock.makefile("rb") as lines:
                if not self._hello(lines.readline(64 * 1024)):
                    return
                self.sock.settimeout(None)
                while line := lines.readline(MAX_LINE + 1):
                    if len(line) > MAX_LINE:
                        self.fail(None, "too_large", "request is too large")
                        return
                    self._dispatch(line)
        except (OSError, ValueError):
            pass
        finally:
            self.close()

    def _hello(self, line):
        try:
            request = json.loads(line)
            request_id = request.get("id")
            params = request.get("params") or {}
            token = str(params.get("token", ""))
            method = request.get("method")
        except (ValueError, AttributeError):
            return False
        if method != "hello" or not hmac.compare_digest(token.encode(), self.bridge.token.encode()):
            self.fail(request_id, "unauthorized", "wrong or missing token")
            return False
        if params.get("protocol") != PROTOCOL:
            self.fail(request_id, "protocol", f"this bridge uses protocol {PROTOCOL}")
            return False
        self.reply(request_id, self.bridge.info)
        return True

    def _dispatch(self, line):
        try:
            request = json.loads(line)
            request_id, method = request["id"], request["method"]
            params = request.get("params") or {}
        except (ValueError, KeyError, TypeError, AttributeError):
            self.fail(None, "bad_request", "expected a JSON object with id and method")
            return
        if method == "ping":
            # Answered here, so the app can tell "busy" from "gone".
            self.reply(request_id, {"busyWith": self.bridge.busy_with})
        elif method not in commands.COMMANDS:
            self.fail(request_id, "unknown_method", f"unknown method: {method}")
        else:
            self.bridge.jobs.put(Job(self, request_id, method, params))


class Bridge:
    def __init__(self):
        self.token = secrets.token_urlsafe(32)
        self.jobs = queue.Queue()
        self.busy_with = None
        self.info = {
            "protocol": PROTOCOL,
            "pid": os.getpid(),
            "blenderVersion": bpy.app.version_string,
        }
        self._connections = set()
        self._lock = threading.Lock()
        self._stopped = False
        self._listener = socket.create_server(("127.0.0.1", 0))
        self._session_file = sessions_dir() / f"{os.getpid()}.json"

    def start(self):
        self._write_session_file()
        threading.Thread(target=self._accept, daemon=True).start()
        bpy.app.timers.register(self._pump, persistent=True)

    def stop(self):
        if self._stopped:
            return
        self._stopped = True
        self._session_file.unlink(missing_ok=True)
        self._listener.close()
        with self._lock:
            connections = list(self._connections)
        for connection in connections:
            connection.close()
        if bpy.app.timers.is_registered(self._pump):
            bpy.app.timers.unregister(self._pump)

    def forget(self, connection):
        with self._lock:
            self._connections.discard(connection)

    def _write_session_file(self):
        self._session_file.parent.mkdir(parents=True, exist_ok=True)
        data = {**self.info, "port": self._listener.getsockname()[1], "token": self.token, "startedAt": time.time()}
        temporary = self._session_file.with_suffix(".tmp")
        temporary.write_text(json.dumps(data), encoding="utf-8")
        os.replace(temporary, self._session_file)

    def _accept(self):
        while not self._stopped:
            try:
                sock, _address = self._listener.accept()
            except OSError:
                return
            connection = Connection(self, sock)
            with self._lock:
                self._connections.add(connection)
            connection.start()

    def _pump(self):
        """Main-thread timer. Runs one job per tick so Blender can redraw."""
        if self._stopped:
            return None
        try:
            job = self.jobs.get_nowait()
        except queue.Empty:
            return IDLE_INTERVAL
        # Work queued by a client that has gone must not change the scene.
        if not job.connection.closed:
            self._run(job)
        return IDLE_INTERVAL if self.jobs.empty() else 0.0

    def _run(self, job):
        self.busy_with = job.method
        try:
            job.connection.reply(job.request_id, commands.COMMANDS[job.method](**job.params))
        except commands.CommandError as ex:
            job.connection.fail(job.request_id, ex.code, str(ex))
        except TypeError as ex:
            job.connection.fail(job.request_id, "bad_params", str(ex))
        except Exception:
            # An exception that escaped would make Blender drop the timer.
            job.connection.fail(job.request_id, "internal", traceback.format_exc(limit=-4))
        finally:
            self.busy_with = None


def start():
    global _bridge
    if _bridge is None:
        _bridge = Bridge()
        _bridge.start()
        atexit.register(stop)


def stop():
    global _bridge
    if _bridge is not None:
        _bridge.stop()
        _bridge = None
        atexit.unregister(stop)
