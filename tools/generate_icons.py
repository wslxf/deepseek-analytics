#!/usr/bin/env python3
"""生成 DeepSeek Analytics 扩展图标（PNG）"""

import struct
import zlib
import os

def create_png(width, height, color):
    """
    创建一个纯色圆角矩形的 PNG 图标。
    使用简单的硬编码 PNG 生成，不依赖任何第三方库。
    """
    # RGBA 像素数据
    pixels = []
    for y in range(height):
        row = b'\x00'  # filter byte
        for x in range(width):
            # 计算圆角遮罩
            rx = min(x, width - 1 - x)
            ry = min(y, height - 1 - y)
            corner_r = min(width, height) // 4
            in_corner = (rx < corner_r and ry < corner_r)
            if in_corner:
                dist = (corner_r - rx) ** 2 + (corner_r - ry) ** 2
                in_circle = dist <= corner_r ** 2
            else:
                in_circle = True

            if in_circle:
                r, g, b, a = color
            else:
                r, g, b, a = (0, 0, 0, 0)
            row += struct.pack('BBBB', r, g, b, a)
        pixels.append(row)

    raw = b''.join(pixels)

    def make_chunk(chunk_type, data):
        chunk = chunk_type + data
        return struct.pack('>I', len(data)) + chunk + struct.pack('>I', zlib.crc32(chunk) & 0xffffffff)

    # PNG 签名
    signature = b'\x89PNG\r\n\x1a\n'
    # IHDR
    ihdr_data = struct.pack('>IIBBBBB', width, height, 8, 6, 0, 0, 0)
    ihdr = make_chunk(b'IHDR', ihdr_data)
    # IDAT
    compressed = zlib.compress(raw)
    idat = make_chunk(b'IDAT', compressed)
    # IEND
    iend = make_chunk(b'IEND', b'')

    return signature + ihdr + idat + iend


def main():
    out_dir = os.path.join(os.path.dirname(os.path.dirname(__file__)), 'icons')
    os.makedirs(out_dir, exist_ok=True)

    # 渐变色：从 #667eea 到 #764ba2
    colors = {
        'icon16.png': (102, 126, 234, 255),
        'icon48.png': (118, 75, 162, 255),
        'icon128.png': (102, 126, 234, 255),
    }

    sizes = {
        'icon16.png': 16,
        'icon48.png': 48,
        'icon128.png': 128,
    }

    for name, size in sizes.items():
        color = colors[name]
        png_data = create_png(size, size, color)
        path = os.path.join(out_dir, name)
        with open(path, 'wb') as f:
            f.write(png_data)
        print(f'OK: generated {path} ({size}x{size})')


if __name__ == '__main__':
    main()
