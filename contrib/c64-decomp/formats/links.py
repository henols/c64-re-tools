"""
Name:        links.py
Description: asset links and byte-exact encode/decode round-trip machinery. A LinkSet ties an
             asset's identity (name, kind, address, dimensions, provenance SHA-256) to the bytes of
             the original program; verify() checks every link against the captured image, and
             roundtrip() asserts that a format's encoder reproduces the original bytes exactly.
Phase:       5 (asset formats).
"""
from __future__ import annotations

from dataclasses import dataclass, field
from pathlib import Path

from . import common


@dataclass(frozen=True)
class AssetLink:
    """One asset's link from the recovered format back to the original program."""
    name: str
    kind: str
    address: int | None
    length: int
    sha256: str
    metadata: dict = field(default_factory=dict)

    @classmethod
    def of(cls, name: str, kind: str, data: bytes, address: int | None = None, metadata=None):
        return cls(name, kind, address, len(data), common.sha256(data), dict(metadata or {}))


class LinkSet:
    """A collection of AssetLinks, keyed by name, with byte-exact verification."""

    def __init__(self):
        self.links: dict[str, AssetLink] = {}

    def add(self, name: str, kind: str, data: bytes, address: int | None = None, metadata=None) -> AssetLink:
        link = AssetLink.of(name, kind, data, address, metadata)
        if name in self.links and self.links[name] != link:
            raise common.RoundtripError(f"{name}: conflicting asset link")
        self.links[name] = link
        return link

    def verify(self, image: bytes) -> list[str]:
        """Every link's bytes at its address must match its recorded SHA-256. Returns problems."""
        problems = []
        for name, link in sorted(self.links.items()):
            if link.address is None:
                continue
            actual = image[link.address:link.address + link.length]
            if len(actual) != link.length:
                problems.append(f"{name}: address ${link.address:04X} + {link.length} exceeds the image")
            elif common.sha256(actual) != link.sha256:
                problems.append(f"{name}: ${link.address:04X} sha256 {common.sha256(actual)} != {link.sha256}")
        return problems

    def verify_bytes(self, assets: dict[str, bytes]) -> list[str]:
        """Verify a decoded asset bundle against the recorded hashes."""
        return [f"{name}: sha256 mismatch" for name, link in sorted(self.links.items())
                if name in assets and common.sha256(assets[name]) != link.sha256]

    def dump(self, path: Path) -> None:
        payload = {name: {"kind": link.kind, "address": link.address, "length": link.length,
                          "sha256": link.sha256, "metadata": link.metadata}
                   for name, link in sorted(self.links.items())}
        import json
        path.write_text(json.dumps(payload, indent=2, sort_keys=True) + "\n", encoding="utf-8")


def roundtrip(encode, decode, data: bytes, label: str = "asset") -> bytes:
    """Assert that decode(encode(data)) reproduces 'data' byte for byte, returning the encoded bytes."""
    encoded = encode(data)
    restored = decode(encoded)
    common.assert_roundtrip(data, restored, label)
    return encoded
