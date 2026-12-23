"""Low-memory analysis: the volume is processed in slabs of z-planes.

The in-memory pipeline holds several whole-volume arrays at once (grey values, label
images, distance maps) and peaks at roughly 25 bytes per voxel. Here every step reads a slab
of planes plus the margin ("halo") that the step needs, and intermediate masks are written
to .npy files in a work folder. So peak memory is set by the slab size, not by the scan.

The voxel classification is identical to the in-memory pipeline (the tests compare them
voxel for voxel):

- Local operations (filters, the ball closing, dropping pore clusters smaller than
  ``min_pore_voxels``) use a halo wide enough that the result in the slab cannot depend on
  anything outside it.
- Global connectivity (which solid piece is the tablet, which cavities are enclosed, which
  pores reach the outside, which clusters percolate) is found by labelling each slab and
  joining labels that touch across slab boundaries (union-find).
- The depth below the surface uses an exact separable distance transform, done plane by
  plane and then column by column.
"""

from __future__ import annotations

import logging
import shutil
import time
from dataclasses import dataclass, field
from pathlib import Path
from typing import Callable

import numpy as np
from scipy import ndimage as ndi
from scipy.sparse import coo_matrix
from scipy.sparse.csgraph import connected_components

from ._utils import edt, slab_ranges, structure
from .segment import classify_solid_phases, resolve_solid_phases

log = logging.getLogger("tabpore")

DEFAULT_BUDGET_GB = 2.0


# ----------------------------------------------------------------------------- disk arrays

class DiskArray:
    """A .npy file read and written in z-slabs with plain file I/O.

    Unlike a memory map, only the slab being processed occupies memory, and the process'
    resident memory stays an honest measure of what the analysis needs.
    """

    def __init__(self, path: str | Path, shape=None, dtype=None, create: bool = False):
        self.path = Path(path)
        if create:
            mm = np.lib.format.open_memmap(self.path, mode="w+", dtype=np.dtype(dtype), shape=tuple(shape))
            mm.flush()
            del mm
        with open(self.path, "rb") as fh:
            version = np.lib.format.read_magic(fh)
            if version == (1, 0):
                shp, fortran, dt = np.lib.format.read_array_header_1_0(fh)
            else:
                shp, fortran, dt = np.lib.format.read_array_header_2_0(fh)
            self.offset = fh.tell()
        if fortran or len(shp) != 3:
            raise ValueError(f"{self.path.name}: expected a C-ordered 3D array")
        self.shape = tuple(int(s) for s in shp)
        self.dtype = np.dtype(dt)
        self.plane = self.shape[1] * self.shape[2]
        self.plane_bytes = self.plane * self.dtype.itemsize
        self._fh = open(self.path, "r+b")

    def __repr__(self) -> str:
        return f"DiskArray({self.path.name}, {self.shape}, {self.dtype})"

    @property
    def ndim(self) -> int:
        return 3

    def read(self, z0: int, z1: int) -> np.ndarray:
        out = np.empty((z1 - z0,) + self.shape[1:], self.dtype)
        self._fh.seek(self.offset + z0 * self.plane_bytes)
        n = self._fh.readinto(memoryview(out.reshape(-1).view(np.uint8)))
        if n != out.nbytes:
            raise IOError(f"{self.path.name}: short read")
        return out

    def write(self, z0: int, data: np.ndarray) -> None:
        a = np.ascontiguousarray(data, dtype=self.dtype)
        if a.ndim == 2:
            a = a[None]
        if a.shape[1:] != self.shape[1:]:
            raise ValueError(f"slab shape {a.shape} does not fit {self.shape}")
        self._fh.seek(self.offset + z0 * self.plane_bytes)
        self._fh.write(memoryview(a.reshape(-1).view(np.uint8)))

    def read_rows(self, y0: int, y1: int) -> np.ndarray:
        """All planes, rows y0:y1 -> (Z, y1 - y0, X)."""
        Z, Y, X = self.shape
        out = np.empty((Z, y1 - y0, X), self.dtype)
        row = X * self.dtype.itemsize
        for z in range(Z):
            self._fh.seek(self.offset + z * self.plane_bytes + y0 * row)
            self._fh.readinto(memoryview(out[z].reshape(-1).view(np.uint8)))
        return out

    def write_rows(self, y0: int, data: np.ndarray) -> None:
        Z, Y, X = self.shape
        a = np.ascontiguousarray(data, dtype=self.dtype)
        row = X * self.dtype.itemsize
        for z in range(Z):
            self._fh.seek(self.offset + z * self.plane_bytes + y0 * row)
            self._fh.write(memoryview(a[z].reshape(-1).view(np.uint8)))

    def gather(self, flat_idx: np.ndarray, chunk: int = 64) -> np.ndarray:
        """Values at flat (C-order) indices, returned in the order given."""
        return gather_flat(self.read, self.shape, flat_idx, chunk)

    def memmap(self) -> np.ndarray:
        """Read-only memory map, for random access (QC figures)."""
        self._fh.flush()
        return np.load(self.path, mmap_mode="r")

    def flush(self) -> None:
        self._fh.flush()

    def close(self) -> None:
        if not self._fh.closed:
            self._fh.close()


def gather_flat(read: Callable[[int, int], np.ndarray], shape, flat_idx: np.ndarray, chunk: int = 64) -> np.ndarray:
    """Values of a slab-readable volume at flat indices (in the order given)."""
    idx = np.asarray(flat_idx, np.int64)
    plane = int(shape[1]) * int(shape[2])
    order = np.argsort(idx, kind="stable")
    s = idx[order]
    out = None
    for z0, z1 in slab_ranges(int(shape[0]), chunk):
        a, b = np.searchsorted(s, [z0 * plane, z1 * plane])
        if a == b:
            continue
        slab = read(z0, z1).reshape(-1)
        vals = slab[s[a:b] - z0 * plane]
        if out is None:
            out = np.empty(idx.size, vals.dtype)
        out[order[a:b]] = vals
    if out is None:
        out = np.empty(0)
    return out


class Work:
    """The work folder holding the intermediate volumes of one low-memory run."""

    def __init__(self, folder: str | Path, keep: bool = False):
        self.folder = Path(folder)
        self.folder.mkdir(parents=True, exist_ok=True)
        self.keep = keep
        self.arrays: dict[str, DiskArray] = {}

    def array(self, name: str, shape, dtype) -> DiskArray:
        if name in self.arrays:
            self.arrays[name].close()
        a = DiskArray(self.folder / f"{name}.npy", shape, dtype, create=True)
        self.arrays[name] = a
        return a

    def drop(self, name: str) -> None:
        a = self.arrays.pop(name, None)
        if a is not None:
            a.close()
            a.path.unlink(missing_ok=True)

    def close(self) -> None:
        for a in self.arrays.values():
            a.flush()
        if not self.keep:
            for a in self.arrays.values():
                a.close()
            shutil.rmtree(self.folder, ignore_errors=True)


@dataclass
class Plan:
    """How many planes a slab may hold for a given working memory per voxel."""

    shape: tuple
    budget_bytes: float

    def chunk(self, bytes_per_voxel: float, halo: int = 0, minimum: int = 4) -> int:
        plane = self.shape[1] * self.shape[2]
        n = int(self.budget_bytes // (bytes_per_voxel * plane)) - 2 * int(halo)
        return int(max(minimum, min(self.shape[0], n)))


# ----------------------------------------------------------------------------- views

class LabelView:
    """A boolean mask defined by label codes, read on demand from a label volume.

    Supports indexing (``view[z]``, ``view[:, y, :]``, ``view[z0:z1]``) and slab reads, so
    the QC figures and exports can use it like an array without holding the whole mask.
    ``np.asarray(view)`` builds the full mask (one byte per voxel).
    """

    def __init__(self, labels: DiskArray, codes):
        self.labels = labels
        self.codes = np.asarray(sorted(codes), np.uint8)
        self.shape = labels.shape
        self.ndim = 3
        self.dtype = np.dtype(bool)
        self._mm = None

    def _lut(self) -> np.ndarray:
        lut = np.zeros(256, bool)
        lut[self.codes] = True
        return lut

    def read(self, z0: int, z1: int) -> np.ndarray:
        return self._lut()[self.labels.read(z0, z1)]

    def __getitem__(self, key):
        if self._mm is None:
            self._mm = self.labels.memmap()
        return self._lut()[np.asarray(self._mm[key])]

    def __array__(self, dtype=None, copy=None):
        out = np.empty(self.shape, bool)
        for z0, z1 in slab_ranges(self.shape[0], 64):
            out[z0:z1] = self.read(z0, z1)
        return out if dtype is None else out.astype(dtype)

    def count(self, chunk: int = 64) -> int:
        lut = self._lut()
        return int(sum(np.count_nonzero(lut[self.labels.read(a, b)]) for a, b in slab_ranges(self.shape[0], chunk)))


# ----------------------------------------------------------------------------- slab labelling

_PLANE_OFFSETS = {6: [(0, 0)],
                  18: [(0, 0), (1, 0), (-1, 0), (0, 1), (0, -1)],
                  26: [(dy, dx) for dy in (-1, 0, 1) for dx in (-1, 0, 1)]}


def _shifted_pairs(a: np.ndarray, b: np.ndarray, dy: int, dx: int):
    """Label pairs (a[y, x], b[y + dy, x + dx]) where both are foreground."""
    Y, X = a.shape
    ya, yb = (slice(0, Y - dy), slice(dy, Y)) if dy >= 0 else (slice(-dy, Y), slice(0, Y + dy))
    xa, xb = (slice(0, X - dx), slice(dx, X)) if dx >= 0 else (slice(-dx, X), slice(0, X + dx))
    p, q = a[ya, xa], b[yb, xb]
    sel = (p > 0) & (q > 0)
    return p[sel], q[sel]


@dataclass
class SlabLabels:
    """Connected components of a volume, found slab by slab."""

    slabs: list            # (z0, z1) per slab
    bases: list            # global label offset of each slab
    connectivity: int
    comp: np.ndarray       # component of each global label (label 1 of slab k -> bases[k])
    sizes: np.ndarray      # voxels per component
    face: np.ndarray | None = None  # component touches a face of the volume
    extra: dict = field(default_factory=dict)

    @property
    def n_comp(self) -> int:
        return int(self.sizes.size)

    def lut(self, k: int, n_local: int) -> np.ndarray:
        """Slab-local label -> component (-1 for background)."""
        b = self.bases[k]
        return np.concatenate([[-1], self.comp[b:b + n_local]]).astype(np.int32)


def label_slabs(read_mask: Callable[[int, int], np.ndarray], Z: int, chunk: int, connectivity: int,
                faces: bool = False, on_slab: Callable | None = None) -> SlabLabels:
    """Label each slab, then join labels that touch across slab boundaries.

    ``on_slab(z0, z1, lab, base)`` is called with each slab's local labels (global label =
    local + base - 1), e.g. to note which labels lie on a surface of interest.
    """
    st = structure(connectivity)
    offsets = _PLANE_OFFSETS[int(connectivity)]
    slabs, bases, counts, face_flags = [], [], [], []
    pa, pb = [], []
    base = 0
    prev = None
    for z0, z1 in slab_ranges(Z, chunk):
        m = read_mask(z0, z1)
        lab, n = ndi.label(m, structure=st, output=np.int32)
        del m
        slabs.append((z0, z1))
        bases.append(base)
        counts.append(np.bincount(lab.reshape(-1), minlength=n + 1)[1:].astype(np.int64))
        if faces:
            f = np.zeros(n + 1, bool)
            for face in (lab[:, 0, :], lab[:, -1, :], lab[:, :, 0], lab[:, :, -1]):
                f[np.unique(face)] = True
            if z0 == 0:
                f[np.unique(lab[0])] = True
            if z1 == Z:
                f[np.unique(lab[-1])] = True
            face_flags.append(f[1:])
        if on_slab is not None:
            on_slab(z0, z1, lab, base)
        first = lab[0]
        if prev is not None:
            pbase, plast = prev
            for dy, dx in offsets:
                a, b = _shifted_pairs(plast, first, dy, dx)
                if a.size:
                    key = np.unique((a.astype(np.int64) + pbase - 1) * (base + n + 1) + (b.astype(np.int64) + base - 1))
                    pa.append(key // (base + n + 1))
                    pb.append(key % (base + n + 1))
        prev = (base, lab[-1].copy())
        base += n
        del lab
    N = base
    cnt = np.concatenate(counts) if counts else np.zeros(0, np.int64)
    if N == 0:
        comp = np.zeros(0, np.int64)
    elif pa:
        a, b = np.concatenate(pa), np.concatenate(pb)
        g = coo_matrix((np.ones(a.size, np.int8), (a, b)), shape=(N, N)).tocsr()
        _, comp = connected_components(g, directed=False)
    else:
        comp = np.arange(N)
    comp = comp.astype(np.int64)
    ncomp = int(comp.max()) + 1 if N else 0
    sizes = np.bincount(comp, weights=cnt, minlength=ncomp).astype(np.int64) if N else np.zeros(0, np.int64)
    face_c = None
    if faces:
        ff = np.concatenate(face_flags) if face_flags else np.zeros(0, bool)
        face_c = np.zeros(ncomp, bool)
        if N:
            face_c[comp[ff]] = True
    return SlabLabels(slabs, bases, int(connectivity), comp, sizes, face_c)


def relabel(read_mask: Callable[[int, int], np.ndarray], sl: SlabLabels, k: int) -> np.ndarray:
    """Component id of every voxel of slab k (-1 for background); repeats the labelling."""
    z0, z1 = sl.slabs[k]
    lab, n = ndi.label(read_mask(z0, z1), structure=structure(sl.connectivity), output=np.int32)
    return sl.lut(k, n)[lab]


# ----------------------------------------------------------------------------- local operations

def closing_ball_slabs(src: DiskArray, dst: DiskArray, radius: float, chunk: int) -> None:
    """Slab version of ``_utils.binary_closing_ball`` (same padding, same result)."""
    Z = src.shape[0]
    if radius <= 0:
        for z0, z1 in slab_ranges(Z, chunk):
            dst.write(z0, src.read(z0, z1))
        return
    r = float(radius)
    pad = int(np.ceil(r)) + 1
    H = 2 * int(np.ceil(r)) + 2  # the closing at a voxel depends on the mask within 2r of it
    for z0, z1 in slab_ranges(Z, chunk):
        a0, a1 = max(0, z0 - H), min(Z, z1 + H)
        lo, hi = (pad if a0 == 0 else 0), (pad if a1 == Z else 0)
        m = np.pad(src.read(a0, a1).view(bool), ((lo, hi), (pad, pad), (pad, pad)))
        dilated = edt(~m) <= r
        del m
        closed = edt(dilated) > r
        del dilated
        c = lo + z0 - a0
        dst.write(z0, closed[c:c + (z1 - z0), pad:-pad, pad:-pad])


def remove_small_slab(mask_window: np.ndarray, min_size: int, core: slice) -> np.ndarray:
    """Drop 26-connected clusters smaller than ``min_size``; exact in ``core`` if the window
    extends at least ``min_size - 1`` planes beyond it (a smaller cluster cannot reach further,
    and a cluster that leaves the window has at least ``min_size`` voxels inside it)."""
    if min_size <= 1:
        return mask_window[core].copy()
    lab, n = ndi.label(mask_window, structure=structure(26), output=np.int32)
    keep = np.bincount(lab.reshape(-1)) >= min_size
    keep[0] = False
    return keep[lab[core]]


# ----------------------------------------------------------------------------- distance below the surface

def depth_map(env: DiskArray, out: DiskArray, work: Work, budget_bytes: float) -> float:
    """Exact Euclidean distance from every envelope voxel to the nearest exterior voxel.

    Same as ``_utils.edt(envelope)`` (voxels outside the array are not background), done as
    an in-plane squared distance map per slice followed by a pass along z for blocks of rows.
    Returns the largest finite depth.
    """
    import edt as _edt

    from ._kernels import edt_axis0_sq

    Z, Y, X = env.shape
    sq = work.array("_depth_sq2d", env.shape, np.float32)
    for z in range(Z):
        e = env.read(z, z + 1)[0].view(bool)
        if not e.any():
            d2 = np.zeros((Y, X), np.float32)
        elif e.all():
            d2 = np.full((Y, X), np.inf, np.float32)
        else:
            d2 = _edt.edtsq(np.ascontiguousarray(e), black_border=False, parallel=1).astype(np.float32, copy=False)
        sq.write(z, d2)
    sq.flush()
    rows = max(1, min(Y, int(budget_bytes // (16 * Z * X))))
    dmax = 0.0
    for y0 in range(0, Y, rows):
        y1 = min(Y, y0 + rows)
        f = sq.read_rows(y0, y1)
        g = np.empty_like(f)
        edt_axis0_sq(f.reshape(Z, -1), g.reshape(Z, -1))
        del f
        np.sqrt(g, out=g)
        dmax = max(dmax, float(np.max(g, where=np.isfinite(g), initial=0.0)))
        out.write_rows(y0, g)
        del g
    out.flush()
    work.drop("_depth_sq2d")
    return dmax


def windowed_edt(read_mask: Callable[[int, int], np.ndarray], Z: int, chunk: int, halo: int,
                 sink: Callable[[int, int, np.ndarray], None]) -> float:
    """Distance map of a mask slab by slab, ``sink(z0, z1, dt_core)`` for each slab.

    A slab's values are exact when they are at most ``halo + 1`` (the nearest background is
    then inside the window); if a larger value appears where the window does not reach the
    end of the volume, the halo is enlarged and the pass repeated. Returns the maximum.
    """
    while True:
        dmax, ok = 0.0, True
        results = []
        for z0, z1 in slab_ranges(Z, chunk):
            a0, a1 = max(0, z0 - halo), min(Z, z1 + halo)
            d = edt(read_mask(a0, a1))[z0 - a0:z1 - a0]
            m = float(np.max(d, where=np.isfinite(d), initial=0.0))
            if m > halo + 1 and not (a0 == 0 and a1 == Z):
                ok = False
                halo = int(np.ceil(m)) + 2
                break
            dmax = max(dmax, m)
            results.append((z0, z1))
            sink(z0, z1, d)
        if ok:
            return dmax
        log.debug("distance map: enlarging the halo to %d planes", halo)


def local_thickness_slabs(read_mask: Callable[[int, int], np.ndarray], Z: int, sizes: int, plan: Plan,
                          dt_out: DiskArray | None = None) -> tuple[dict, float]:
    """Local thickness slab by slab; returns ({radius (float32): voxel count}, dmax).

    Same radii and result as :func:`tabpore.porosity.local_thickness` on the whole mask.
    If ``dt_out`` is given, the pore distance map is written to it.
    """
    from ._kernels import paint_local_thickness

    chunk0 = plan.chunk(11, halo=16)

    def sink(z0, z1, d):
        if dt_out is not None:
            dt_out.write(z0, d)

    dmax = windowed_edt(read_mask, Z, chunk0, 16, sink)
    counts: dict = {}
    if dmax <= 0:
        return counts, dmax
    radii = np.unique(np.round(np.logspace(np.log10(dmax), 0, max(int(sizes), 2)), 3))[::-1]
    asc = np.ascontiguousarray(radii[::-1], np.float64)
    R2 = int(np.ceil(radii[0])) + 1   # centres that can reach the slab
    R3 = int(np.ceil(dmax)) + 1       # makes the distance map exact at those centres
    chunk = plan.chunk(16, halo=R2 + R3)
    for z0, z1 in slab_ranges(Z, chunk):
        w0, w1 = max(0, z0 - R2), min(Z, z1 + R2)
        v0, v1 = max(0, w0 - R3), min(Z, w1 + R3)
        m3 = read_mask(v0, v1)
        dt = edt(m3)[w0 - v0:w1 - v0]
        m2 = np.ascontiguousarray(m3[w0 - v0:w1 - v0])
        del m3
        ridx = np.empty(m2.shape, np.int16)
        for z in range(m2.shape[0]):  # plane by plane: the float64 copy stays small
            ridx[z] = np.searchsorted(asc, dt[z].astype(np.float64), side="right") - 1
        del dt
        out = np.zeros((z1 - z0,) + m2.shape[1:], np.float32)
        c0 = z0 - w0
        paint_local_thickness(ridx, asc, m2, out, c0, c0 + (z1 - z0))
        mc = m2[c0:c0 + (z1 - z0)]
        out[mc & (out == 0)] = 1.0
        vals, cnt = np.unique(out[mc], return_counts=True)
        for v, c in zip(vals.tolist(), cnt.tolist()):
            counts[v] = counts.get(v, 0) + int(c)
        del ridx, m2, out, mc
    return counts, dmax


# ----------------------------------------------------------------------------- memory

def rss_anon_gb() -> float | None:
    """Resident memory of this process, GB: anonymous memory on Linux (memory-mapped files that the
    system can drop are left out); elsewhere the resident set from psutil if it is installed, else None."""
    try:
        with open("/proc/self/status") as fh:
            for line in fh:
                if line.startswith("RssAnon:"):
                    return int(line.split()[1]) * 1024 / 1e9
    except OSError:
        pass
    try:
        import psutil

        return psutil.Process().memory_info().rss / 1e9
    except Exception:  # psutil missing or unsupported
        return None


class _Step:
    """Like ``_utils.step`` but also logs the step's peak resident memory."""

    def __init__(self, name: str, peaks: dict):
        self.name, self.peaks = name, peaks

    def __enter__(self):
        self.t0 = time.perf_counter()
        log.info("%s ...", self.name)
        self.mem = PeakMemory().__enter__()
        return self

    def __exit__(self, *exc):
        self.mem.__exit__(*exc)
        dt = time.perf_counter() - self.t0
        if self.mem.known:
            self.peaks[self.name] = round(self.mem.peak_gb, 2)
            log.info("%s done (%.1f s, peak memory %.2f GB)", self.name, dt, self.mem.peak_gb)
        else:
            self.peaks[self.name] = None
            log.info("%s done (%.1f s)", self.name, dt)
        return False


class PeakMemory:
    """Samples resident memory in a background thread; ``.peak_gb`` after exit, ``.known`` False where the
    platform gives no reading (``rss_anon_gb``)."""

    def __init__(self, interval: float = 0.2):
        self.interval = interval
        self.peak_gb = 0.0
        self.known = False
        self._stop = None

    def __enter__(self):
        import threading

        self._stop = threading.Event()

        def run():
            while not self._stop.is_set():
                v = rss_anon_gb()
                if v is not None:
                    self.peak_gb, self.known = max(self.peak_gb, v), True
                time.sleep(self.interval)

        self._t = threading.Thread(target=run, daemon=True)
        self._t.start()
        return self

    def __exit__(self, *exc):
        self._stop.set()
        self._t.join()
        v = rss_anon_gb()
        if v is not None:
            self.peak_gb, self.known = max(self.peak_gb, v), True
        return False


# ----------------------------------------------------------------------------- the analysis

def _denoise_reader(source, method: str, params: dict):
    """Slab reader of the filtered volume (same values as filtering the whole volume)."""
    Z = source.shape[0]
    if method == "median" and params.get("size", 1) > 1:
        h = int(params["size"]) // 2

        def f(v):
            return ndi.median_filter(v, size=params["size"])
    elif method == "gaussian" and params.get("sigma", 0) > 0:
        h = int(4.0 * float(params["sigma"]) + 0.5)  # scipy's kernel radius (truncate = 4)

        def f(v):
            return ndi.gaussian_filter(v.astype(np.float32, copy=False), sigma=params["sigma"])
    else:
        return None

    def read(z0, z1):
        a0, a1 = max(0, z0 - h), min(Z, z1 + h)
        return f(source.read(a0, a1))[z0 - a0:z1 - a0]

    return read


def analyze_lowmem(source, config=None, *, meta=None, voxel_size_um: float | None = None,
                   workdir: str | Path | None = None):
    """Run the full analysis in slabs. ``source`` has ``shape``, ``dtype`` and ``read(z0, z1)``
    (:class:`tabpore.io.VolumeSource` for a file, :class:`tabpore.io.ArraySource` for an array).

    Returns an :class:`~tabpore.pipeline.AnalysisResult` whose masks are read on demand from
    the label volume in the work folder (``result.labels``: 0 outside, 1 solid, 2 open pore,
    3 closed pore).
    """
    import tempfile

    from .config import Config
    from .pipeline import AnalysisResult, choose_filter
    from .porosity import _iter_planes, _profile_frame, density_porosity, psd_from_counts, tablet_geometry
    from .segment import (Segmentation, SegmentationError, circle_planes, circle_value_from_planes,
                          threshold_from_samples)

    cfg = config or Config()
    t_start = time.perf_counter()
    Z, Y, X = shape = tuple(int(s) for s in source.shape)
    size = Z * Y * X
    vs = voxel_size_um or (meta.voxel_size_um if meta else None) or cfg.voxel_size_um
    voxel_units = vs is None
    if voxel_units:
        log.warning("Voxel size unknown: all lengths are reported in voxels.")
        vs = 1.0
    budget = float(cfg.memory_limit_gb or DEFAULT_BUDGET_GB) * 1e9
    plan = Plan(shape, budget)
    folder = Path(workdir) if workdir else Path(tempfile.mkdtemp(prefix="tabpore_work_"))
    work = Work(folder, keep=bool(cfg.keep_workdir))
    log.info("Low-memory mode: %s (%.0f M voxels) in slabs of z-planes, working budget %.1f GB, work folder %s",
             shape, size / 1e6, budget / 1e9, folder)
    full = cfg.envelope_mode == "full"
    warnings: list[str] = []
    seg_warnings: list[str] = []
    peaks: dict = {}

    def step(name):
        return _Step(name, peaks)
    n_sample = 4_000_000
    idx = None if size <= n_sample else np.random.default_rng(cfg.seed).integers(0, size, n_sample)

    def samples_of(read):
        if idx is None:
            return np.concatenate([read(a, b).reshape(-1) for a, b in slab_ranges(Z, 32)])
        return gather_flat(read, shape, idx, chunk=plan.chunk(12))

    def circle_of(read):
        return circle_value_from_planes(np.stack([read(z, z + 1)[0] for z in circle_planes(Z)]))

    def bright_solid(d, t):
        return (d < t) if cfg.pores_are_bright else (d > t)

    # ------------------------------------------------------------------ 1 denoise
    with step("1/6 Denoising"):
        prep: dict = {}
        if cfg.denoise == "auto":
            circ = circle_of(source.read) if cfg.ignore_value is None else None
            raw = threshold_from_samples(samples_of(source.read), "otsu", pores_are_bright=cfg.pores_are_bright,
                                         ignore_value=cfg.ignore_value, circle_value=circ)
            if full:
                method, params = "gaussian", {"sigma": 0.5}
                why = "auto: ROI mode has no air to measure noise from, using gaussian 0.5 (set denoise explicitly to override)"
                log.warning("Noise cannot be measured in ROI mode (--envelope full); using a gaussian filter, "
                            "sigma 0.5. Set --denoise to override.")
            else:
                method, params, why = choose_filter(raw.cnr)
            prep["raw_contrast_to_noise"] = raw.cnr
        else:
            method = cfg.denoise
            params = {"size": int(cfg.median_size)} if method == "median" else (
                {"sigma": float(cfg.gaussian_sigma)} if method == "gaussian" else {})
            why = "configured"
        prep.update({"filter": method, **params, "selected": why})
        log.info("Denoising: %s %s (%s)", method, params or "", why)
        filt = _denoise_reader(source, method, params)
        if filt is None:
            den_read = source.read
            den_array = None
        else:
            probe = filt(0, 1)
            den_array = work.array("denoised", shape, probe.dtype)
            ch = plan.chunk(16, halo=3)
            for z0, z1 in slab_ranges(Z, ch):
                den_array.write(z0, filt(z0, z1))
            den_array.flush()
            den_read = den_array.read

    # ------------------------------------------------------------------ 2 threshold
    with step("2/6 Thresholding"):
        circ = circle_of(den_read) if cfg.ignore_value is None else None
        thr = threshold_from_samples(samples_of(den_read), cfg.threshold_method, cfg.threshold_value,
                                     cfg.multiotsu_classes, cfg.pores_are_bright, ignore_value=cfg.ignore_value,
                                     circle_value=circ)
        T, ign = thr.value, thr.ignore_value

    # ------------------------------------------------------------------ 3 segmentation
    with step("3/6 Segmenting tablet and pores"):
        ch = plan.chunk(24)   # labelling: mask, int32 labels, component lookup and its temporaries
        solid = work.array("solid", shape, np.uint8)
        for z0, z1 in slab_ranges(Z, ch):
            d = den_read(z0, z1)
            s = bright_solid(d, T)
            if ign is not None:
                s &= d != ign
            solid.write(z0, s)
        solid.flush()
        read_solid = lambda a, b: solid.read(a, b).view(bool)
        env = work.array("envelope", shape, np.uint8)
        n_ext = 0
        touches = False
        if full:
            for z0, z1 in slab_ranges(Z, ch):
                env.write(z0, np.ones((z1 - z0, Y, X), np.uint8))
        else:
            cc = label_slabs(read_solid, Z, ch, 26)
            if cc.n_comp == 0:
                raise SegmentationError("No voxels above the threshold; check the threshold or pores_are_bright")
            big = int(np.argmax(cc.sizes))
            tablet = work.array("tablet", shape, np.uint8)
            for k, (z0, z1) in enumerate(cc.slabs):
                tablet.write(z0, relabel(read_solid, cc, k) == big)
            tablet.flush()
            closed = work.array("closed", shape, np.uint8)
            r = cfg.closing_vox(None if voxel_units else vs)
            closing_ball_slabs(tablet, closed, r, plan.chunk(14, halo=2 * int(np.ceil(r)) + 2))
            closed.flush()
            work.drop("tablet")
            read_bg = lambda a, b: ~closed.read(a, b).view(bool)
            cc = label_slabs(read_bg, Z, ch, 6, faces=True)
            outside = cc.face if cc.face is not None else np.zeros(0, bool)
            for k, (z0, z1) in enumerate(cc.slabs):
                g = relabel(read_bg, cc, k)
                hole = (g >= 0) & ~outside[np.maximum(g, 0)]
                e = closed.read(z0, z1).view(bool) | hole
                env.write(z0, e)
                n_ext += int(e.size - np.count_nonzero(e))
                faces = [e[:, 0, :], e[:, -1, :], e[:, :, 0], e[:, :, -1]]
                if z0 == 0:
                    faces.append(e[0])
                if z1 == Z:
                    faces.append(e[-1])
                touches = touches or any(bool(f.any()) for f in faces)
            work.drop("closed")
            if touches:
                seg_warnings.append(
                    "The tablet envelope touches the edge of the volume: the tablet may be cut off by the "
                    "field of view or crop, or a sample holder may be attached. Porosity of the visible part "
                    "is still meaningful, but tablet volume, dimensions and density-based porosity are not.")
            if n_ext / size < 0.02:
                seg_warnings.append("Almost no air around the tablet was found. If this is a region of "
                                    "interest inside the tablet, use envelope_mode 'full'.")
        env.flush()

        # pores, without clusters smaller than min_pore_voxels (26-connected)
        labels = work.array("labels", shape, np.uint8)
        h = int(cfg.min_pore_voxels) if cfg.min_pore_voxels > 1 else 0
        ch2 = plan.chunk(28, halo=h)  # labelling a noisy pore mask needs scipy's merge table too
        removed = n_env = n_pore = 0
        for z0, z1 in slab_ranges(Z, ch2):
            a0, a1 = max(0, z0 - h), min(Z, z1 + h)
            e = env.read(a0, a1).view(bool)
            p = e & ~solid.read(a0, a1).view(bool)
            core = slice(z0 - a0, z1 - a0)
            pk = remove_small_slab(p, int(cfg.min_pore_voxels), core)
            ec = e[core]
            removed += int(np.count_nonzero(p[core])) - int(np.count_nonzero(pk))
            n_env += int(np.count_nonzero(ec))
            n_pore += int(np.count_nonzero(pk))
            lab = ec.astype(np.uint8)
            lab[pk] = 2
            labels.write(z0, lab)
        labels.flush()
        phi = n_pore / max(n_env, 1)
        if phi > 0.6:
            seg_warnings.append(f"Porosity of {phi:.0%} is implausibly high for a tablet; check the threshold "
                                "(QC histogram) and pores_are_bright.")
        for w in seg_warnings:
            log.warning(w)
        warnings += seg_warnings

        # open pores: connected through pore space (and the outside) to the volume faces
        conn = int(cfg.connectivity)
        read_space = (lambda a, b: labels.read(a, b) == 2) if full else \
            (lambda a, b: np.isin(labels.read(a, b), (0, 2)))
        cc = label_slabs(read_space, Z, ch, conn, faces=True)
        is_open = cc.face if cc.face is not None else np.zeros(0, bool)
        n_open = 0
        for k, (z0, z1) in enumerate(cc.slabs):
            g = relabel(read_space, cc, k)
            lab = labels.read(z0, z1)
            pore = lab == 2
            op = pore & (g >= 0) & is_open[np.maximum(g, 0)]
            lab[pore & ~op] = 3
            n_open += int(np.count_nonzero(op))
            labels.write(z0, lab)
        labels.flush()
        cc_closed = label_slabs(lambda a, b: labels.read(a, b) == 3, Z, ch, conn)

    envelope_v = LabelView(labels, (1, 2, 3))
    pores_v = LabelView(labels, (2, 3))
    open_v = LabelView(labels, (2,))
    exterior_v = None if full else LabelView(labels, (0,))
    seg = Segmentation(envelope=envelope_v, pores=pores_v, exterior=exterior_v,
                       removed_pore_voxels=removed, warnings=seg_warnings)

    # ------------------------------------------------------------------ 4 metrics
    with step("4/6 Porosity metrics"):
        geom = tablet_geometry(envelope_v, cfg.compression_axis, cfg.seed, full_mode=full)
        depth = None
        dmax_depth = 0.0
        if not full:
            depth = work.array("depth", shape, np.float32)
            dmax_depth = depth_map(env, depth, work, budget)
        vox_mm3 = (vs / 1000.0) ** 3
        por = {"total_percent": 100.0 * n_pore / n_env, "pore_volume_mm3": n_pore * vox_mm3,
               "solid_volume_mm3": (n_env - n_pore) * vox_mm3, "envelope_voxels": n_env, "pore_voxels": n_pore,
               "small_pores_removed_voxels": int(removed)}
        shell = cfg.shell_vox(None if voxel_units else vs)
        if depth is not None and shell > 0:
            n_core = n_pc = 0
            for z0, z1 in slab_ranges(Z, ch):
                core = depth.read(z0, z1) > shell
                n_core += int(np.count_nonzero(core))
                n_pc += int(np.count_nonzero((labels.read(z0, z1) >= 2) & core))
            por["core_percent"] = 100.0 * n_pc / n_core if n_core else float("nan")
            por["shell_excluded_um"] = shell * vs
        else:
            por["core_percent"] = por["total_percent"]
            por["shell_excluded_um"] = 0.0
        por["open_percent"] = 100.0 * n_open / n_env
        por["closed_percent"] = 100.0 * (n_pore - n_open) / n_env
        por["open_fraction_of_pores"] = n_open / n_pore if n_pore else float("nan")
        por["n_closed_pores"] = cc_closed.n_comp
        if cc_closed.n_comp:
            esd = (6.0 * cc_closed.sizes * vs ** 3 / np.pi) ** (1.0 / 3.0)
            por["closed_pore_esd_um"] = {"mean": float(esd.mean()), "median": float(np.median(esd)),
                                         "max": float(esd.max())}
        por["connectivity"] = conn

        # profiles (same binning as porosity_profiles)
        nb = int(cfg.profile_bins)
        t0b = geom.t_min - 0.5
        dt_bin = (geom.t_max + 0.5 - t0b) / nb
        dr_bin = (geom.r_max + 0.5) / nb
        acc = {k: np.zeros((2, nb), np.int64) for k in ("axial", "radial")}
        lab_k = None
        for z, t, rr in _iter_planes(shape, geom.centroid_vox, geom.axis):
            if lab_k is None or not (lab_k[0] <= z < lab_k[1]):
                lab_k = (z, min(Z, z + ch), labels.read(z, min(Z, z + ch)))
            plane = lab_k[2][z - lab_k[0]]
            e = plane > 0
            if not e.any():
                continue
            p = plane >= 2
            ti = np.clip(((t - t0b) / dt_bin).astype(np.int64), 0, nb - 1)
            ri = np.clip((rr / dr_bin).astype(np.int64), 0, nb - 1)
            for key, ix in (("axial", ti), ("radial", ri)):
                acc[key][0] += np.bincount(ix[e], minlength=nb)
                acc[key][1] += np.bincount(ix[p], minlength=nb)
        lab_k = None
        frames = []
        for key, width in (("axial", dt_bin), ("radial", dr_bin)):
            frames.append(_profile_frame(key, (np.arange(nb) + 0.5) * width * vs, acc[key]))
        if depth is not None and dmax_depth > 0:
            dd_bin = dmax_depth / nb
            cnt = np.zeros((2, nb), np.int64)
            for z0, z1 in slab_ranges(Z, 16):
                lab = labels.read(z0, z1)
                e = lab > 0
                if not e.any():
                    continue
                di = np.clip((depth.read(z0, z1) / dd_bin).astype(np.int64), 0, nb - 1)
                cnt[0] += np.bincount(di[e], minlength=nb)
                cnt[1] += np.bincount(di[lab >= 2], minlength=nb)
            frames.append(_profile_frame("depth", (np.arange(nb) + 0.5) * dd_bin * vs, cnt))
        import pandas as pd

        profiles = pd.concat(frames, ignore_index=True)

        perc = _percolation_slabs(labels, depth, geom, shell, conn, ch)
        sens = _sensitivity_slabs(den_read, env, thr, cfg, n_env, plan)
        density = None
        if cfg.tablet_mass_mg is not None:
            env_mm3 = geom.envelope_voxels * (vs / 1000.0) ** 3
            density = density_porosity(env_mm3, cfg.tablet_mass_mg, cfg.true_density_g_cm3, por["total_percent"])
            if touches:
                warnings.append("Density-based porosity is unreliable: the tablet is not fully inside the volume.")
            if voxel_units:
                warnings.append("Density-based porosity needs the voxel size; ignore it.")
        work.drop("solid")

    pore_dt = None
    psd, psd_summary = None, {}
    if cfg.psd:
        with step("5/6 Pore size distribution (local thickness)"):
            pore_dt = work.array("pore_dt", shape, np.float32) if cfg.network else None
            counts, _ = local_thickness_slabs(lambda a, b: labels.read(a, b) >= 2, Z, cfg.psd_sizes, plan, pore_dt)
            psd, psd_summary = psd_from_counts(counts, vs)
    network = None
    if cfg.network:
        if cfg.network_method == "snow":
            log.warning("The SNOW network needs the whole volume in memory; low-memory mode builds the "
                        "centreline (streams) network instead.")
        with step("6/6 Pore network (centrelines)"):
            from .streams import extract_streams

            env_mm3 = geom.envelope_voxels * (vs / 1000.0) ** 3
            network = extract_streams(labels, vs, depth=depth, pore_dt=pore_dt, prune=cfg.stream_prune,
                                      ingress=cfg.ingress, fluid=_fluid(cfg), chunk=plan.chunk(16),
                                      envelope_volume_mm3=env_mm3)
    if depth is not None and not cfg.keep_workdir:
        work.drop("depth")
    if pore_dt is not None and not cfg.keep_workdir:
        work.drop("pore_dt")
    vol_view = den_array.memmap() if den_array is not None else _SourceView(source)
    sp_spec = resolve_solid_phases(cfg, thr)
    solid_phases = None
    if sp_spec:
        solid_phases = classify_solid_phases(
            den_read, lambda a, b: labels.read(a, b) == 1, shape, sp_spec, vs, n_env, chunk=ch
        )
    res = AnalysisResult(cfg, meta, vs, voxel_units, thr, seg, open_v, geom, por, perc, sens, profiles, psd,
                         psd_summary, density, network, vol_view, time.perf_counter() - t_start, warnings, prep,
                         solid_phases=solid_phases)
    res.labels = labels
    res.work = work
    res.memory["peak_gb_by_step"] = peaks
    log.info("Porosity %.2f %% (core %.2f %%, open %.2f %%, closed %.2f %%) in %.1f s",
             por["total_percent"], por["core_percent"], por["open_percent"], por["closed_percent"], res.runtime_s)
    return res


def _fluid(cfg) -> dict:
    return {"surface_tension_n_m": float(cfg.surface_tension_n_m), "viscosity_pa_s": float(cfg.viscosity_pa_s),
            "contact_angle_deg": float(cfg.contact_angle_deg)}


class _SourceView:
    """Indexing on a slab source (for the QC figure planes)."""

    def __init__(self, source):
        self.source = source
        self.shape = source.shape
        self.ndim = 3

    def __getitem__(self, key):
        key = key if isinstance(key, tuple) else (key,)
        kz = key[0]
        if isinstance(kz, (int, np.integer)):
            return self.source.read(int(kz), int(kz) + 1)[0][key[1:]]
        z0, z1, st = kz.indices(self.shape[0])
        return self.source.read(z0, z1)[::st][(slice(None),) + key[1:]]


def _percolation_slabs(labels: DiskArray, depth: DiskArray | None, geom, shell: float, conn: int, chunk: int) -> dict:
    """:func:`tabpore.porosity.percolation_through_thickness` slab by slab."""
    Z, Y, X = labels.shape
    tops, bottoms = [], []
    if depth is None:
        k = int(np.argmax(np.abs(geom.axis)))

        def read(a, b):
            return labels.read(a, b) >= 2

        def on_slab(z0, z1, lab, base):
            if k == 0:
                t = lab[0] if z0 == 0 else None
                b = lab[-1] if z1 == Z else None
            elif k == 1:
                t, b = lab[:, 0, :], lab[:, -1, :]
            else:
                t, b = lab[:, :, 0], lab[:, :, -1]
            for arr, out in ((t, tops), (b, bottoms)):
                if arr is not None:
                    u = np.unique(arr)
                    out.append(u[u > 0].astype(np.int64) + base - 1)

        region_name = "volume faces along the axis"
    else:
        cos45 = np.cos(np.pi / 4)

        def read(a, b):
            return (labels.read(a, b) >= 2) & (depth.read(a, b) > shell)

        def on_slab(z0, z1, lab, base):
            a0, a1 = max(0, z0 - 2), min(Z, z1 + 2)
            dw = depth.read(a0, a1)
            dc = dw[z0 - a0:z1 - a0]
            band = (dc > shell) & (dc <= shell + 1.0)
            bz, by, bx = np.nonzero(band)
            if not bz.size:
                return
            gz = bz + z0

            def diff(dz, dy, dx):
                return (dw[np.clip(gz + dz, 0, Z - 1) - a0, np.clip(by + dy, 0, Y - 1), np.clip(bx + dx, 0, X - 1)]
                        - dw[np.clip(gz - dz, 0, Z - 1) - a0, np.clip(by - dy, 0, Y - 1), np.clip(bx - dx, 0, X - 1)])

            grad = np.stack([diff(2, 0, 0), diff(0, 2, 0), diff(0, 0, 2)], axis=1)
            grad[~np.isfinite(grad)] = 0.0
            norm = np.linalg.norm(grad, axis=1)
            norm[norm == 0] = 1.0
            cos = -(grad @ geom.axis) / norm
            lb = lab[bz, by, bx]
            for sel, out in ((cos > cos45, tops), (cos < -cos45, bottoms)):
                u = np.unique(lb[sel])
                out.append(u[u > 0].astype(np.int64) + base - 1)

        region_name = f"core (> {shell:g} voxels deep)"
    cc = label_slabs(read, Z, chunk, conn, on_slab=on_slab)
    region_vox = int(cc.sizes.sum())
    top = np.unique(cc.comp[np.concatenate(tops)]) if tops and sum(a.size for a in tops) else np.zeros(0, np.int64)
    bot = np.unique(cc.comp[np.concatenate(bottoms)]) if bottoms and sum(a.size for a in bottoms) else np.zeros(0, np.int64)
    perc = np.intersect1d(top, bot)
    perc_vox = int(cc.sizes[perc].sum()) if perc.size else 0
    return {
        "percolates": bool(perc.size),
        "n_percolating_clusters": int(perc.size),
        "percolating_fraction_of_pores": perc_vox / region_vox if region_vox else 0.0,
        "region": region_name,
        "connectivity": conn,
    }


def _sensitivity_slabs(den_read, env: DiskArray, thr, cfg, n_env: int, plan: Plan) -> list:
    """:func:`tabpore.segment.threshold_sensitivity` slab by slab."""
    if thr.air_peak is None or thr.solid_peak is None:
        return []
    steps = cfg.sensitivity_steps
    sep = thr.solid_peak - thr.air_peak
    ts = [thr.value + float(d) * sep for d in steps]
    counts = np.zeros(len(ts), np.int64)
    ms = int(cfg.min_pore_voxels)
    h = ms if ms > 1 else 0
    Z = env.shape[0]
    for z0, z1 in slab_ranges(Z, plan.chunk(28, halo=h)):
        a0, a1 = max(0, z0 - h), min(Z, z1 + h)
        v = den_read(a0, a1)
        e = env.read(a0, a1).view(bool)
        core = slice(z0 - a0, z1 - a0)
        for i, t in enumerate(ts):
            solid = (v < t) if cfg.pores_are_bright else (v > t)
            pore = e & ~solid
            counts[i] += int(np.count_nonzero(remove_small_slab(pore, ms, core) if ms > 1 else pore[core]))
    return [
        {"step_fraction_of_peak_separation": float(d), "threshold": float(t),
         "porosity_percent": float(100.0 * c / max(n_env, 1))}
        for d, t, c in zip(steps, ts, counts)
    ]
