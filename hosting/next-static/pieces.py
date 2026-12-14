#!/usr/bin/env python3
"""Small pieces of the large runtime files (15 December 2026).

A work laptop's model downloads stopped on every try: each large response began and about 10 MB arrived, then
nothing, most likely a network security scanner that lets the start of a large binary through and holds the rest.
The model cache (packages/browser-model-manager/src/cache/model-cache.ts, SMALL_PIECE_BYTES) then asks for such a
file again as small pieces, but only after every try at the file itself was cut short; a download that works never
asks for one. This writes those pieces beside the runtime, derived from the staged bytes and nothing else:

  runtime/pieces/<file sha256>.json   {"schemaVersion":1,"sha256","size","pieceBytes","pieces":[{"sha256","size"}]}
  runtime/pieces/<piece sha256>.bin   bytes [i*PIECE_BYTES, (i+1)*PIECE_BYTES) of that file

for every runtime file larger than PIECE_BYTES, except the retired whole encoder's chunks (manifest.encoder: no route
has fetched it since the streamed encoder, so its gigabyte of pieces would never be asked for). The pinned manifests
are unchanged; the client checks every piece against its list and the reassembled file against the manifest's own pin.
The models mirror does not carry pieces (its prefixes in hosting/publish-targets.json leave runtime/pieces/ out).
"""
import argparse
import hashlib
import json
from pathlib import Path

PIECE_BYTES = 4 * 1024 * 1024  # SMALL_PIECE_BYTES in packages/browser-model-manager/src/cache/model-cache.ts
PIECED = ('assets', 'chunks', 'encoder-stream', 'photo')


def sha256(data):
    return hashlib.sha256(data).hexdigest()


def retired(runtime):
    """The retired whole encoder's chunk digests (and its own), never fetched by any route."""
    manifest = runtime / 'manifest.json'
    if not manifest.is_file():
        return set()
    encoder = json.loads(manifest.read_text()).get('encoder') or {}
    out = {part['sha256'] for part in encoder.get('chunks') or []}
    if encoder.get('sha256'):
        out.add(encoder['sha256'])
    return out


def write_pieces(runtime, out=None):
    """Writes the pieces of every large runtime file under `runtime` into `out` (default runtime/pieces)."""
    runtime = Path(runtime)
    out = Path(out) if out else runtime / 'pieces'
    out.mkdir(parents=True, exist_ok=True)
    skip = retired(runtime)
    files = pieces = written = 0
    for name in PIECED:
        for item in sorted((runtime / name).rglob('*')):
            if not item.is_file() or item.stat().st_size <= PIECE_BYTES:
                continue
            data = item.read_bytes()
            digest = sha256(data)
            listing = out / f'{digest}.json'
            if digest in skip or listing.exists():  # retired, or the same bytes at another path
                continue
            listed = []
            for at in range(0, len(data), PIECE_BYTES):
                piece = data[at:at + PIECE_BYTES]
                piece_digest = sha256(piece)
                target = out / f'{piece_digest}.bin'
                if not target.exists():
                    target.write_bytes(piece)
                    written += len(piece)
                listed.append({'sha256': piece_digest, 'size': len(piece)})
                pieces += 1
            listing.write_text(json.dumps({'schemaVersion': 1, 'sha256': digest, 'size': len(data),
                                           'pieceBytes': PIECE_BYTES, 'pieces': listed}, separators=(',', ':')))
            files += 1
    return {'files': files, 'pieces': pieces, 'bytes': written}


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__.split('\n')[0])
    parser.add_argument('--runtime', type=Path, required=True)
    parser.add_argument('--output', type=Path)
    args = parser.parse_args()
    print(json.dumps(write_pieces(args.runtime, args.output)))
