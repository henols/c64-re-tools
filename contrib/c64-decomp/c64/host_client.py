"""
Name:        host_client.py
Description: a minimal Python client for the c64-re-tools Host Runtime wire protocol (4-byte big-endian
             length + UTF-8 JSON frames, optional raw attachment frames). Used by c64-recomp to reach
             VICE's monitor disassembler (c64_disassemble), chip state, memory and control sessions
             without depending on the TypeScript internals (decision D11).
Phase:       1 (external opcode oracle).
"""
from __future__ import annotations

import json
import os
import socket
import struct
from typing import Any

HEADER_BYTES = 4
MAX_FRAME_BYTES = 1024 * 1024
MAX_ATTACHMENT_BYTES = 16 * 1024 * 1024
PROTOCOL_ID = "c64-re-tools-host"
PROTOCOL_VERSION = 6


class HostError(RuntimeError):
    """An error reply from the Host Runtime (a WireFailure)."""

    def __init__(self, code: str, message: str):
        super().__init__(message)
        self.code = code
        self.message = message


def _read_frame(sock: socket.socket) -> bytes:
    header = sock.recv(HEADER_BYTES)
    if len(header) < HEADER_BYTES:
        raise ConnectionError("host closed the connection while reading a frame header")
    length = struct.unpack(">I", header)[0]
    if length > MAX_FRAME_BYTES:
        raise ConnectionError(f"host announced a frame of {length} bytes, above the {MAX_FRAME_BYTES} limit")
    parts = []
    remaining = length
    while remaining > 0:
        chunk = sock.recv(min(remaining, 65536))
        if not chunk:
            raise ConnectionError("host closed the connection mid-frame")
        parts.append(chunk)
        remaining -= len(chunk)
    return b"".join(parts)


def _encode_frame(message: dict, attachments: list[bytes]) -> bytes:
    if any(len(data) > MAX_FRAME_BYTES for data in attachments):
        raise ValueError("an attachment exceeds the maximum frame size")
    total = sum(len(data) for data in attachments)
    if total > MAX_ATTACHMENT_BYTES:
        raise ValueError("the attachments exceed the maximum size")
    announced = dict(message)
    if attachments:
        announced["attachments"] = [len(data) for data in attachments]
    body = json.dumps(announced, separators=(",", ":")).encode("utf-8")
    if len(body) > MAX_FRAME_BYTES:
        raise ValueError("the message exceeds the maximum frame size")
    parts = [struct.pack(">I", len(body)), body]
    for data in attachments:
        for start in range(0, len(data) or 1, MAX_FRAME_BYTES):
            part = data[start:start + MAX_FRAME_BYTES]
            parts.append(struct.pack(">I", len(part)))
            parts.append(part)
    return b"".join(parts)


class HostClient:
    """A connection to a c64-re-tools Host Runtime, with request/reply and heartbeat."""

    def __init__(self, host: str | None = None, release: str | None = None,
                 video_standard: str = "pal", role: str = "vice-session", timeout: float = 30.0):
        host = host or os.environ.get("C64RT_HOST", "127.0.0.1:6464")
        self.host = host
        self.release = release or os.environ.get("C64RT_RELEASE", "2.8.0")
        self.video_standard = video_standard
        self.role = role
        self.timeout = timeout
        self.socket: socket.socket | None = None
        self.ready: dict[str, Any] = {}
        self._next_id = 1

    def __enter__(self) -> "HostClient":
        self.connect()
        return self

    def __exit__(self, *_exc) -> None:
        self.close()

    def connect(self) -> None:
        if self.socket is not None:
            return
        host, port = self.host.rsplit(":", 1)
        sock = socket.create_connection((host, int(port)), timeout=self.timeout)
        sock.settimeout(self.timeout)
        hello = {
            "type": "hello",
            "protocol": PROTOCOL_ID,
            "version": PROTOCOL_VERSION,
            "release": self.release,
            "role": self.role,
        }
        if self.role == "vice-session":
            hello["videoStandard"] = self.video_standard
        sock.sendall(_encode_frame(hello, []))
        ready = json.loads(_read_frame(sock))
        if ready.get("type") == "error":
            err = ready.get("error", {})
            raise HostError(err.get("code", "handshake-error"), err.get("message", str(ready)))
        if ready.get("type") != "ready":
            raise ConnectionError(f"unexpected handshake reply: {ready}")
        self.ready = ready
        self.socket = sock

    def ping(self) -> None:
        """Send one heartbeat ping (call between long idle waits; >30 s idle closes the session)."""
        self.request_raw({"type": "ping"}, [])

    def close(self) -> None:
        if self.socket is not None:
            try:
                self.socket.close()
            finally:
                self.socket = None

    def request_raw(self, message: dict, attachments: list[bytes]) -> dict:
        if self.socket is None:
            raise ConnectionError("not connected to the Host Runtime")
        request_id = None
        if message.get("type") == "request":
            request_id = self._next_id
            self._next_id += 1
            message["id"] = request_id
        self.socket.sendall(_encode_frame(message, attachments))
        while True:
            body = json.loads(_read_frame(self.socket))
            kind = body.get("type")
            if kind == "ping" or kind == "pong":
                continue
            if kind != "reply":
                raise ConnectionError(f"unexpected host message: {body}")
            if body.get("id") != request_id:
                raise ConnectionError("host reply out of sequence")
            sizes = body.get("attachments", [])
            received = []
            for size in sizes:
                chunks = []
                remaining = size
                while remaining > 0:
                    chunk = _read_frame(self.socket)
                    if len(chunk) > remaining:
                        raise ConnectionError("attachment frame exceeds its announced size")
                    chunks.append(chunk)
                    remaining -= len(chunk)
                received.append(b"".join(chunks))
            body["received_attachments"] = received
            if "error" in body:
                err = body["error"]
                raise HostError(err.get("code", "unknown"), err.get("message", str(err)))
            return body

    def request(self, op: str, params: dict | None = None, attachments: list[bytes] | None = None) -> Any:
        """Send one VICE-session operation and return its result."""
        result = self.request_raw({"type": "request", "op": op, "params": params or {}}, attachments or [])
        return result.get("result")

    def memory_write(self, address: int, data: bytes, space: str = "c64", view: str = "cpu") -> dict:
        return self.request("memoryWrite", {"address": address, "data": data.hex(), "space": space, "view": view})

    def memory_read(self, address: int, size: int, space: str = "c64", view: str = "cpu") -> bytes:
        """Read up to 4096 bytes per request (the protocol limit), joining all chunks."""
        chunks = []
        for start in range(0, size, 4096):
            length = min(4096, size - start)
            result = self.request("memoryRead", {
                "address": (address + start) & 0xFFFF, "size": length, "space": space, "view": view,
            })
            chunks.append(bytes.fromhex(result["data"]))
        return b"".join(chunks)

    def program_load(self, data: bytes, address: int | None = None) -> dict:
        params = {} if address is None else {"address": address}
        return self.request("programLoad", params, [data])

    def autostart(self, data: bytes, run: bool = False, file_type: str = "prg",
                  index: int = 0) -> dict:
        """Attach PRG/image bytes through VICE's autostart, running it if `run` is true."""
        return self.request("autostart", {"type": file_type, "index": index, "run": run}, [data])

    def disassemble(self, address: int, count: int, space: str = "c64", view: str = "cpu") -> list[dict]:
        """VICE monitor disassembly, limited to 256 instructions per request."""
        out = []
        while len(out) < count:
            n = min(256, count - len(out))
            part = self.request("disassemble", {"address": address, "count": n, "space": space, "view": view})
            instructions = part["instructions"]
            if not instructions:
                break
            out.extend(instructions)
            address = instructions[-1]["address"] + len(instructions[-1]["bytes"]) // 2
        return out

    # Live reference-harness operations (Phase 3). Thin wrappers over the VICE-session operations.

    def execution(self, action: str, count: int | None = None, space: str = "c64",
                  anchor: dict | None = None) -> dict:
        params = {"action": action, "space": space}
        if count is not None:
            params["count"] = count
        if anchor is not None:
            params["anchor"] = anchor
        return self.request("execution", params)

    def run_until(self, target: dict, timeout_frames: int = 1) -> dict:
        return self.request("runUntil", {"target": target, "timeoutFrames": timeout_frames})

    def observe(self, params: dict) -> dict:
        return self.request("observe", params)

    def screen_capture(self) -> dict:
        return self.request("screenCapture", {})

    def sid(self) -> dict:
        return self.request("sid", {})

    def cia(self, which: str = "both") -> dict:
        return self.request("cia", {"which": which})

    def registers_set(self, values: dict, space: str = "c64") -> dict:
        return self.request("registersSet", {"space": space, "values": values})

    def registers_get(self, space: str = "c64") -> dict:
        return self.request("registersGet", {"space": space})

    def reset(self, mode: str = "hard", run: bool = False) -> dict:
        return self.request("reset", {"mode": mode, "run": run})

    def keyboard(self, data: str) -> dict:
        return self.request("keyboard", {"data": data})

    def cpu_history(self, limit: int = 200, space: str = "c64") -> list[dict]:
        return self.request("cpuHistory", {"limit": limit, "space": space})["entries"]

    def trace(self, points: list[dict], frames: int, max_hits: int = 10000) -> dict:
        return self.request("trace", {"points": points, "frames": frames, "maxHits": max_hits})

    def snapshot_save(self, name: str) -> dict:
        return self.request("snapshot", {"action": "save", "name": name})

    def snapshot_restore(self, name: str) -> dict:
        return self.request("snapshot", {"action": "restore", "name": name})

