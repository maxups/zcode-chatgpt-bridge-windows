#!/usr/bin/env python3
"""Create a deterministic macOS release including locked runtime dependencies."""
from pathlib import Path
from zipfile import ZipFile, ZipInfo, ZIP_DEFLATED
import json, hashlib

root = Path(__file__).resolve().parent.parent
version = json.loads((root / 'package.json').read_text())['version']
dest = root / 'dist'
dest.mkdir(exist_ok=True)
archive = dest / f'zcode-chatgpt-bridge-{version}-macos.zip'
with ZipFile(archive, 'w', compression=ZIP_DEFLATED, compresslevel=9) as z:
    for p in sorted(root.rglob('*')):
        rel = p.relative_to(root)
        if any(x in {'.git', 'dist', '__pycache__', '.DS_Store', 'verification'} for x in rel.parts):
            continue
        if p.is_symlink():
            raise RuntimeError(f'Refusing symlink: {rel}')
        if not p.is_file():
            continue
        if p.suffix in {'.log', '.pyc'} or p.name in {'.env', 'state.json'}:
            raise RuntimeError(f'Refusing private/runtime file: {rel}')
        info = ZipInfo(f'zcode-chatgpt-bridge/{rel.as_posix()}', (2026, 10, 16, 0, 0, 0))
        info.compress_type = ZIP_DEFLATED
        executable = p.suffix == '.command' or rel.as_posix() == 'bin/bridge.mjs'
        info.external_attr = (0o100755 if executable else 0o100644) << 16
        z.writestr(info, p.read_bytes())
digest = hashlib.sha256(archive.read_bytes()).hexdigest()
(dest / 'SHA256SUMS.txt').write_text(f'{digest}  {archive.name}\n')
print(f'{archive.name}: {archive.stat().st_size} bytes; sha256={digest}')
