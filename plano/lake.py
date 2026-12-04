"""A project's data lake: Parquet tables in a local folder or a bucket.

    raw/<source>/<hash>.parquet      source snapshots
    tables/<table>/<hash>.parquet    node outputs (content-addressed)
    runs/<run_id>.json               one record per run
    _manifest.json                   table name -> current file and how it was made

Files are immutable and named by their content, so a manifest is a complete
version of the lake. The manifest is written last, so a reader never sees a
table that is not fully written.

This module must only import the standard library, pandas and pyarrow: node
subprocesses load it inside the project's own environment.
"""

import hashlib
import io
import json
from pathlib import Path

import pandas as pd
import pyarrow as pa
import pyarrow.parquet as pq
from pyarrow import fs

MANIFEST = "_manifest.json"


class Lake:
    def __init__(self, url: str):
        if url.startswith("file://"):
            Path(url[7:]).mkdir(parents=True, exist_ok=True)
        self.fs, root = fs.FileSystem.from_uri(url)
        self.root = root.rstrip("/")
        self.url = url
        self.local = isinstance(self.fs, fs.LocalFileSystem)

    def _p(self, key: str) -> str:
        return f"{self.root}/{key}"

    def _mkdirs(self, path: str) -> None:
        if self.local:  # object stores have no folders
            self.fs.create_dir(path.rsplit("/", 1)[0], recursive=True)

    # bytes and JSON
    def write_bytes(self, key: str, data: bytes) -> None:
        path = self._p(key)
        self._mkdirs(path)
        with self.fs.open_output_stream(path) as f:
            f.write(data)

    def read_bytes(self, key: str) -> bytes:
        with self.fs.open_input_stream(self._p(key)) as f:
            return f.read()

    def write_json(self, key: str, obj) -> None:
        self.write_bytes(key, json.dumps(obj, indent=1, default=str).encode())

    def read_json(self, key: str):
        try:
            return json.loads(self.read_bytes(key))
        except (FileNotFoundError, OSError):
            return None

    def exists(self, key: str) -> bool:
        return self.fs.get_file_info(self._p(key)).type == fs.FileType.File

    def list(self, prefix: str = "") -> dict[str, int]:
        """Relative path -> size for every file under prefix."""
        sel = fs.FileSelector(self._p(prefix).rstrip("/"), recursive=True, allow_not_found=True)
        n = len(self.root) + 1
        return {i.path[n:]: i.size for i in self.fs.get_file_info(sel) if i.type == fs.FileType.File}

    # tables
    def write_table(self, prefix: str, df: pd.DataFrame) -> str:
        """Write df as Parquet under prefix/, named by its content; returns the key."""
        table = pa.Table.from_pandas(df, preserve_index=False)
        buf = io.BytesIO()
        pq.write_table(table, buf, compression="zstd")
        data = buf.getvalue()
        key = f"{prefix}/{hashlib.sha256(data).hexdigest()[:16]}.parquet"
        if not self.exists(key):
            self.write_bytes(key, data)
        return key

    def read_arrow(self, key: str) -> pa.Table:
        return pq.read_table(self._p(key), filesystem=self.fs)

    def read_table(self, key: str) -> pd.DataFrame:
        return self.read_arrow(key).to_pandas()

    # manifest
    def manifest(self) -> dict:
        return self.read_json(MANIFEST) or {"tables": {}}

    def save_manifest(self, m: dict) -> None:
        self.write_json(MANIFEST, m)

    def copy_to(self, other: "Lake") -> int:
        """Copy files other is missing (or that differ in size), manifest last."""
        theirs = other.list()
        todo = [k for k, size in self.list().items() if k != MANIFEST and theirs.get(k) != size]
        for k in todo:
            other.write_bytes(k, self.read_bytes(k))
        if self.exists(MANIFEST):
            other.write_bytes(MANIFEST, self.read_bytes(MANIFEST))
        return len(todo)
