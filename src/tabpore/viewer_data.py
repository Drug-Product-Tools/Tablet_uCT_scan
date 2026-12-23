"""Data for the results viewer of the tabpore app (``viewer/`` in a results folder).

The viewer shows three orthogonal slices with the pores coloured, the channel network and the
pore space in 3D, and the charts. It reads:

* ``labels_<i>.png``: the label volume (0 outside, 1 solid, 2 open pore, 3 closed pore) on a display
  grid of every f-th voxel (f chosen so that no axis exceeds ``max_display`` voxels), as tiles of
  8-bit PNG images;
* ``grey_<i>.jpg``: the (denoised) CT averaged in blocks of 2f voxels, as JPEG tiles;
* ``envelope_mesh.json``: the tablet surface as a triangle mesh;
* ``channels.b64.txt``: the channel network as typed arrays (base64 text; the layout is in meta.json);
* ``meta.json``: sizes, profiles, pore sizes, uptake curve and summary numbers.

Coordinates: display voxel i along an axis sits at ``i * display_voxel_um`` from the corner of the
displayed box, which starts at ``crop_origin_zyx`` (analysis voxels).
"""

from __future__ import annotations

import base64
import json
import logging
import math
from pathlib import Path

import numpy as np

log = logging.getLogger("tabpore")

MAX_DISPLAY = 600         # display grid: at most this many voxels along any axis
MAX_VERTICES = 420_000    # channel centreline points drawn in 3D
ATLAS_PX = 4096           # largest tile image edge


def _planes(vol):
    """Plane reader z -> 2D array for an ndarray, a memmap, a DiskArray or a slab view."""
    if isinstance(vol, np.ndarray):
        return lambda z: np.asarray(vol[z])
    if hasattr(vol, "read"):
        return lambda z: np.asarray(vol.read(z, z + 1)[0])
    return lambda z: np.asarray(vol[z])


def _block(vol, a: int, b: int) -> np.ndarray:
    if isinstance(vol, np.ndarray) or not hasattr(vol, "read"):
        return np.asarray(vol[a:b])
    return np.asarray(vol.read(a, b))


def _labels_of(res):
    if res.labels is not None:
        return res.labels
    from .pipeline import label_volume

    return label_volume(res.segmentation.envelope, res.segmentation.pores, res.open_mask)


def _atlas(vol3: np.ndarray, out: Path, stem: str, fmt: str) -> dict:
    from PIL import Image

    nz, ny, nx = vol3.shape
    cols, rows = max(1, ATLAS_PX // nx), max(1, ATLAS_PX // ny)
    per = cols * rows
    files = []
    for a in range(-(-nz // per)):
        zs = range(a * per, min((a + 1) * per, nz))
        rr = -(-len(zs) // cols)
        img = np.zeros((rr * ny, cols * nx), np.uint8)
        for k, z in enumerate(zs):
            i, j = divmod(k, cols)
            img[i * ny:(i + 1) * ny, j * nx:(j + 1) * nx] = vol3[z]
        f = out / f"{stem}_{a}.{fmt}"
        if fmt == "png":
            Image.fromarray(img, "L").save(f, compress_level=6)
        else:
            Image.fromarray(img, "L").save(f, quality=85)
        files.append(f.name)
    return {"files": files, "cols": cols, "per": per, "shape_zyx": [nz, ny, nx]}


def _mesh(env: np.ndarray, vox_um: float) -> dict:
    """Tablet surface from the display-grid envelope, coarsened to about 70 cells along its longest axis."""
    from scipy import ndimage as ndi
    from skimage.measure import marching_cubes

    fm = max(1, math.ceil(max(env.shape) / 70))
    e = np.pad(env, fm, constant_values=0).astype(np.float32)
    s = [(d // fm) * fm for d in e.shape]
    e = e[:s[0], :s[1], :s[2]].reshape(s[0] // fm, fm, s[1] // fm, fm, s[2] // fm, fm).mean(axis=(1, 3, 5))
    e = ndi.gaussian_filter(e, 0.7)
    if e.max() <= 0.5 or e.min() >= 0.5:
        return {"positions_xyz_um": [], "triangles": []}
    v, faces, *_ = marching_cubes(e, 0.5)
    v_um = (v * fm + (fm - 1) / 2 - fm) * vox_um
    return {"positions_xyz_um": np.round(v_um[:, ::-1], 1).ravel().tolist(),
            "triangles": faces.astype(int).ravel().tolist()}


def _clean(obj):
    """JSON-safe copy: NaN and infinities become None."""
    if isinstance(obj, dict):
        return {str(k): _clean(v) for k, v in obj.items()}
    if isinstance(obj, (list, tuple)):
        return [_clean(v) for v in obj]
    if isinstance(obj, (float, np.floating)):
        return float(obj) if math.isfinite(obj) else None
    if isinstance(obj, np.integer):
        return int(obj)
    if isinstance(obj, np.bool_):
        return bool(obj)
    return obj


def _simplify(a: int, b: int, step: int) -> np.ndarray:
    i = np.arange(a, b, step)
    if i[-1] != b - 1:
        i = np.append(i, b - 1)
    return i


def _channels(net, lo_zyx, vs: float, out: Path, max_vertices: int) -> dict | None:
    """The channels that carry the most water (open) and the largest closed ones, as typed arrays."""
    ch, nodes = net.channels, net.nodes
    ptr, zyx, r_um, t_s = net.path_ptr, net.path_zyx, net.path_r_um, net.path_t_s
    n_ch = len(ch)
    up = net.uptake
    timed = up is not None and len(up) > 0 and np.isfinite(t_s).any()
    t_ref = None
    if timed:  # time scale of the arrival view: when 99.5 % of the open pore volume is reached
        wf = up["wetted_fraction"].to_numpy()
        t_ref = float(up["time_s"].to_numpy()[min(int(np.searchsorted(wf, 0.995)), len(up) - 1)])
        t_ref = t_ref if t_ref > 0 else None
        timed = t_ref is not None
    step = 2
    lens = np.diff(ptr)
    est = np.ceil(lens / step) + 1
    op = ch["open"].to_numpy(bool) if n_ch else np.zeros(0, bool)
    sup = ch["supplies_um3"].to_numpy(float) if n_ch else np.zeros(0)
    vol = ch["volume_um3"].to_numpy(float) if n_ch else np.zeros(0)
    o_idx = np.flatnonzero(op)
    key_o = sup[o_idx] if timed and sup[o_idx].any() else vol[o_idx]   # without the ingress model: by size
    o_idx = o_idx[np.argsort(-key_o, kind="stable")]
    c_idx = np.flatnonzero(~op)
    c_idx = c_idx[np.argsort(-vol[c_idx], kind="stable")]
    o_keep = o_idx[np.cumsum(est[o_idx]) <= int(0.8 * max_vertices)]
    c_keep = c_idx[np.cumsum(est[c_idx]) <= int(0.2 * max_vertices)]
    keep = np.sort(np.concatenate([o_keep, c_keep])).astype(np.int64)
    rank = np.zeros(n_ch)
    rank[o_keep] = 1 - np.arange(len(o_keep)) / max(len(o_keep) - 1, 1)
    rank[c_keep] = 1 - np.arange(len(c_keep)) / max(len(c_keep) - 1, 1)
    max_sup = float(sup[o_idx].max()) if len(o_idx) and sup[o_idx].max() > 0 else 1.0

    vi = [_simplify(int(ptr[k]), int(ptr[k + 1]), step) for k in keep]
    cstart = np.zeros(len(keep) + 1, np.uint32)
    cstart[1:] = np.cumsum([len(a) for a in vi]) if vi else []
    vidx = np.concatenate(vi) if vi else np.zeros(0, np.int64)
    nv = int(cstart[-1])
    pos = zyx[vidx][:, ::-1].astype(np.int64) - np.asarray(lo_zyx[::-1], np.int64)
    vpos = np.clip(pos, 0, 65534).astype(np.uint16)
    max_r = float(np.nanmax(r_um)) if r_um.size else vs
    ru = max(vs / 5.0, max_r / 255.0, 0.05)     # radius unit, µm (uint8 codes)
    vr = np.clip(np.round(r_um[vidx] / ru), 1, 255).astype(np.uint8)
    vt = np.full(nv, 65535, np.uint16)
    if timed:
        tf = t_s[vidx]
        ok = np.isfinite(tf)
        vt[ok] = np.round(65534 * np.sqrt(np.clip(tf[ok] / t_ref, 0, 1))).astype(np.uint16)
    C = ch.iloc[keep]
    kind = C["kind"].map({"link": 0, "branch": 1, "single": 2, "loop": 3}).fillna(0).to_numpy().astype(np.uint8)
    cinfo = (C["open"].to_numpy().astype(np.uint8) | (kind << 1) | (C["inlet"].to_numpy().astype(np.uint8) << 3))
    crmean = np.clip(np.round(C["r_mean_um"].to_numpy() / ru), 1, 255).astype(np.uint8)
    crmin = np.clip(np.round(np.nan_to_num(C["r_min_um"].to_numpy(), posinf=0) / ru), 1, 255).astype(np.uint8)
    crank = np.clip(np.round(255 * rank[keep]), 0, 255).astype(np.uint8)
    with np.errstate(divide="ignore"):
        lsup = np.log10(np.maximum(C["supplies_um3"].to_numpy(float), 1e-30) / max_sup)
    csup = np.clip(np.round(255 * (1 + lsup / 5)), 0, 255).astype(np.uint8)    # 5 decades
    csup[~C["open"].to_numpy(bool)] = 0
    clen = C["length_um"].to_numpy().astype(np.float32)
    ctort = C["tortuosity"].to_numpy().astype(np.float32)
    # pockets: pore systems whose centreline is one node (no channel), at least 3 voxels across
    iso = nodes["kind"] == "isolated"
    pk = nodes[iso & (nodes["radius_um"] >= 1.5 * vs)]
    pk = pk.iloc[np.argsort(-pk["volume_um3"].to_numpy(), kind="stable")[:200_000]]
    pk_pos = np.clip(np.round(np.c_[pk["x_um"], pk["y_um"], pk["z_um"]] / vs - np.asarray(lo_zyx[::-1])),
                     0, 65534).astype(np.uint16)
    pk_r = np.clip(np.round(pk["radius_um"].to_numpy() / ru), 1, 255).astype(np.uint8)
    pk_open = pk["open"].to_numpy().astype(np.uint8)
    pk_rank = np.clip(np.round(255 * (1 - np.arange(len(pk)) / max(len(pk) - 1, 1))), 0, 255).astype(np.uint8)

    arrays = [("cstart", cstart), ("clen", clen), ("ctort", ctort), ("vpos", vpos.ravel()), ("vt", vt),
              ("pkpos", pk_pos.ravel()), ("vr", vr), ("cinfo", cinfo.astype(np.uint8)), ("crmean", crmean),
              ("crmin", crmin), ("crank", crank), ("csup", csup), ("pkr", pk_r), ("pkopen", pk_open),
              ("pkrank", pk_rank)]
    layout, blob, off = {}, bytearray(), 0
    for name, a in arrays:
        a = np.ascontiguousarray(a)
        pad = (-off) % a.dtype.itemsize
        blob += b"\0" * pad
        off += pad
        layout[name] = {"offset": off, "length": int(a.size), "dtype": a.dtype.name}
        blob += a.astype(a.dtype.newbyteorder("<")).tobytes()
        off += a.nbytes
    (out / "channels.b64.txt").write_bytes(base64.b64encode(bytes(blob)))

    L = ch["length_um"].to_numpy(float) if n_ch else np.zeros(0)
    rm = ch["r_mean_um"].to_numpy(float) if n_ch else np.zeros(0)
    rb = np.array([0, 10, 15, 20, 25, 30, 40, 50, 75, 100, np.inf]) * max(1.0, vs / 10.0)
    wl = [float(L[op & (rm >= a) & (rm < b)].sum()) for a, b in zip(rb[:-1], rb[1:])]
    open_volume = float(vol[op].sum() + nodes.loc[nodes["open"], "volume_um3"].sum())
    return {"layout": layout, "nv": nv, "nc": int(len(keep)), "npk": int(len(pk)), "t_ref_s": t_ref, "timed": bool(timed),
            "radius_unit_um": ru, "pos_unit_um": vs, "stats": net.stats, "n_channels_total": int(n_ch),
            "open_length_by_radius_um": {"edges_um": [float(x) for x in rb[:-1]], "length_um": wl},
            "n_open_shown": int(len(o_keep)), "n_open_total": int(len(o_idx)), "n_closed_shown": int(len(c_keep)),
            "n_closed_total": int(len(c_idx)), "max_supply_um3": max_sup, "n_pockets_all": int(iso.sum()),
            "open_volume_um3": open_volume, "fluid": net.fluid}


def export_viewer(res, out_dir: str | Path, sample: str = "sample", *, max_display: int = MAX_DISPLAY,
                  max_vertices: int = MAX_VERTICES) -> dict:
    """Write the viewer data for an :class:`~tabpore.pipeline.AnalysisResult` to ``out_dir``."""
    out = Path(out_dir)
    out.mkdir(parents=True, exist_ok=True)
    for q in out.iterdir():
        if q.is_file():
            q.unlink()
    vs = float(res.voxel_size_um)
    labels = _labels_of(res)
    L = _planes(labels)
    Z, Y, X = (int(s) for s in labels.shape)

    # the box holding the tablet, at full resolution
    zany, yany, xany = np.zeros(Z, bool), np.zeros(Y, bool), np.zeros(X, bool)
    for z in range(Z):
        e = L(z) > 0
        if e.any():
            zany[z] = True
            yany |= e.any(axis=1)
            xany |= e.any(axis=0)
    if not zany.any():
        raise ValueError("no tablet found in the label volume")
    lo, hi = [], []
    ext = [int(np.flatnonzero(a)[-1] - np.flatnonzero(a)[0] + 1) for a in (zany, yany, xany)]
    f = max(1, math.ceil(max(ext) / max_display))       # display factor
    for a, n in zip((zany, yany, xany), (Z, Y, X)):
        idx = np.flatnonzero(a)
        lo.append(max(int(idx[0]) - 4 * f, 0))
        hi.append(min(int(idx[-1]) + 4 * f + 1, n))
    zs = list(range(lo[0], hi[0], f))
    ys, xs = slice(lo[1], hi[1], f), slice(lo[2], hi[2], f)
    ny, nx = len(range(lo[1], hi[1], f)), len(range(lo[2], hi[2], f))
    lab = np.empty((len(zs), ny, nx), np.uint8)
    po, pc, pe = (np.zeros(len(zs), np.int64) for _ in range(3))
    sp = getattr(res, "solid_phases", None)
    sp_phases = sp["phases"] if sp and sp.get("phases") and len(sp["phases"]) >= 2 and res.volume is not None else None
    G_planes = _planes(res.volume) if sp_phases is not None else None
    if sp_phases is not None:
        from .segment import assign_solid_phase_codes
    for k, z in enumerate(zs):
        pl = L(z)
        sub = pl[ys, xs]
        if sp_phases is not None:
            sub = sub.copy()
            sm = sub == 1
            if sm.any():
                gpl = G_planes(z)[ys, xs]
                codes = assign_solid_phase_codes(gpl, sm, sp_phases, base_code=4)
                sub[sm] = codes[sm]
        lab[k] = sub
        pe[k], po[k], pc[k] = np.count_nonzero(pl), np.count_nonzero(pl == 2), np.count_nonzero(pl == 3)
    vox = f * vs
    label_scale = 36 if sp_phases is not None else 85
    lab_atlas = _atlas(lab * np.uint8(label_scale), out, "labels", "png")

    # grey: block means of 2f voxels over the same box
    grey = None
    gvol = res.volume
    if gvol is not None:
        b = 2 * f
        gz, gy, gx = ((h - l) // b for l, h in zip(lo, hi))
        if min(gz, gy, gx) >= 1:
            g = np.zeros((gz, gy, gx), np.float32)
            for k in range(gz):
                a0 = lo[0] + b * k
                blk = _block(gvol, a0, a0 + b)[:, lo[1]:lo[1] + b * gy, lo[2]:lo[2] + b * gx].astype(np.float32)
                g[k] = blk.reshape(b, gy, b, gx, b).mean(axis=(0, 2, 4))
            vmin, vmax = np.percentile(g[::2, ::2, ::2], [0.5, 99.5])
            vmax = vmax if vmax > vmin else vmin + 1.0
            g8 = np.clip((g - vmin) / (vmax - vmin) * 255 + 0.5, 0, 255).astype(np.uint8)
            grey = _atlas(g8, out, "grey", "jpg")
            grey["window"] = [float(vmin), float(vmax)]

    mesh = _mesh(lab > 0, vox)
    (out / "envelope_mesh.json").write_text(json.dumps(mesh, separators=(",", ":")))

    net = None
    if res.network is not None and hasattr(res.network, "channels"):
        net = _channels(res.network, lo, vs, out, max_vertices)

    s = res.summary(sample)
    prof = {}
    if res.profiles is not None and len(res.profiles):
        for k, gdf in res.profiles.groupby("profile"):
            prof[str(k)] = {"pos_um": gdf["position_um"].round(2).tolist(),
                            "porosity_pct": gdf["porosity_percent"].round(3).tolist()}
    psd = None
    if res.psd is not None and len(res.psd):
        psd = {"diameter_um": res.psd["diameter_um"].round(2).tolist(),
               "volume_fraction": res.psd["volume_fraction"].round(5).tolist()}
    up = None
    if net is not None and net["timed"]:
        u = res.network.uptake
        up = {"time_s": u["time_s"].tolist(), "fraction": u["wetted_fraction"].round(5).tolist()}
    with np.errstate(invalid="ignore", divide="ignore"):
        sl_open = np.where(pe > 0, 100 * po / np.maximum(pe, 1), np.nan)
        sl_closed = np.where(pe > 0, 100 * pc / np.maximum(pe, 1), np.nan)
    meta = {
        "format": 1, "sample": sample, "voxel_size_um": vs, "voxel_size_known": not res.voxel_units,
        "display_factor": f, "display_voxel_um": vox, "grey_factor": 2, "crop_origin_zyx": lo,
        "analysed_shape_zyx": [Z, Y, X], "label_scale": label_scale, "solid_phases": sp,
        "labels_atlas": lab_atlas, "grey_atlas": grey,
        "slice_open_pct": [None if not np.isfinite(v) else round(float(v), 3) for v in sl_open],
        "slice_closed_pct": [None if not np.isfinite(v) else round(float(v), 3) for v in sl_closed],
        "profiles": prof, "psd": psd, "uptake": up, "net": net,
        "sensitivity": [{"step": r["step_fraction_of_peak_separation"], "threshold": round(r["threshold"], 3),
                         "porosity_pct": round(r["porosity_percent"], 3)} for r in (res.sensitivity or [])],
        "summary": {k: s[k] for k in ("porosity", "solid_phases", "tablet", "threshold", "preprocessing", "percolation",
                                      "pore_size_local_thickness", "density_porosity", "warnings", "runtime_s",
                                      "memory", "input", "tabpore_version", "created_utc", "config")},
    }
    meta = _clean(meta)
    sizes = {q.name: q.stat().st_size for q in out.iterdir() if q.is_file()}
    meta["file_bytes"] = sizes
    (out / "meta.json").write_text(json.dumps(meta, separators=(",", ":"), allow_nan=False))
    log.info("Viewer data: display grid %d x %d x %d at %.3g µm, %d channels drawn, %.1f MB",
             len(zs), ny, nx, vox, net["nc"] if net else 0, sum(sizes.values()) / 1e6)
    return meta
