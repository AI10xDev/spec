"""Generate the four bundled raster icons using only the Python standard library."""
from pathlib import Path
from struct import pack
from zlib import compress, crc32


def chunk(kind, data):
    return pack(">I", len(data)) + kind + data + pack(">I", crc32(kind + data))


def pixel(x, y):
    if max(abs(x - 8) - 5, 0) ** 2 + max(abs(y - 8) - 5, 0) ** 2 > 9:
        return (0, 0, 0, 0)
    if 4 <= x < 8 and abs(x - (7 - abs(y - 8))) <= 0.82:
        return (210, 182, 255, 255)
    if 8.5 <= x < 12.5 and 10 <= y < 11.5:
        return (161, 229, 240, 255)
    return (24, 19, 35, 255)


icons = Path(__file__).resolve().parents[1] / "extension" / "icons"
icons.mkdir(parents=True, exist_ok=True)
for size in (16, 32, 48, 128):
    rows = bytearray()
    for row in range(size):
        rows.append(0)
        for col in range(size):
            rows.extend(pixel((col + 0.5) * 16 / size, (row + 0.5) * 16 / size))
    (icons / f"icon-{size}.png").write_bytes(
        b"\x89PNG\r\n\x1a\n"
        + chunk(b"IHDR", pack(">IIBBBBB", size, size, 8, 6, 0, 0, 0))
        + chunk(b"IDAT", compress(rows))
        + chunk(b"IEND", b"")
    )
