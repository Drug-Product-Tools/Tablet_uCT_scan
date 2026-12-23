"""Grey-level thresholding and tablet / pore segmentation.

Definitions
-----------
solid     voxels brighter than the air/solid threshold (darker if ``pores_are_bright``)
envelope  the tablet's bulk volume: solid + all pores inside it. Built from the
          largest solid component by a morphological closing (ball of radius
          ``closing_radius_vox``, so surface-open pores narrower than ~2r are
          included) followed by filling of internal cavities.
exterior  everything outside the envelope (air, holder, reconstruction corners)
pores     envelope voxels that are not solid
"""

from __future__ import annotations

import logging
from dataclasses import dataclass, field

import numpy as np
from scipy import ndimage as ndi

from ._utils import (binary_closing_ball, fill_holes, largest_component,
                     remove_small_components, sample_values, slab_ranges, touches_border)

log = logging.getLogger("tabpore")

THRESHOLD_METHODS = ("otsu", "multiotsu", "iso50", "manual")


class SegmentationError(RuntimeError):
    """Raised when the tablet cannot be separated from the background."""


@dataclass
class ThresholdResult:
    method: str
    value: float                     # air/solid threshold used for segmentation
    thresholds: list[float]          # all thresholds (several for multi-Otsu)
    air_peak: float | None           # histogram mode of the air/pore class
    solid_peak: float | None         # histogram mode of the solid class
    hist_counts: np.ndarray          # full histogram, for QC plots
    hist_centers: np.ndarray
    noise_sigma: float | None = None # noise SD estimated from the air peak
    notes: list[str] = field(default_factory=list)
    ignore_value: float | None = None  # grey value left out (given, or a detected circle mask)

    @property
    def cnr(self) -> float | None:
        """Contrast-to-noise ratio: (solid peak - air peak) / noise SD."""
        if self.noise_sigma is None or self.air_peak is None or self.solid_peak is None or self.noise_sigma <= 0:
            return None
        return abs(self.solid_peak - self.air_peak) / self.noise_sigma

    def to_dict(self) -> dict:
        return {
            "method": self.method,
            "value": self.value,
            "all_thresholds": self.thresholds,
            "air_peak": self.air_peak,
            "solid_peak": self.solid_peak,
            "noise_sigma": self.noise_sigma,
            "contrast_to_noise": self.cnr,
            "ignored_value": self.ignore_value,
            "notes": self.notes,
        }


@dataclass
class Segmentation:
    envelope: np.ndarray             # bool
    pores: np.ndarray                # bool, inside envelope
    exterior: np.ndarray | None      # bool, None in 'full' (ROI) mode
    removed_pore_voxels: int = 0
    warnings: list[str] = field(default_factory=list)

    @property
    def solid(self) -> np.ndarray:
        return self.envelope & ~self.pores


def _mode(values: np.ndarray, nbins: int, drop: float | None) -> float | None:
    """Histogram mode of one class. Values exactly at ``drop`` (the data-range limit) are
    left out unless they are most of the class: clipping piles voxels into one bin that
    would otherwise outweigh the real peak."""
    if values.size == 0:
        return None
    if drop is not None:
        rest = values[values != drop]
        if rest.size >= 0.2 * values.size:
            values = rest
    if np.ptp(values) == 0:
        return float(values[0])
    counts, edges = np.histogram(values, bins=nbins)
    smooth = ndi.gaussian_filter1d(counts.astype(np.float64), 2.0)
    k = int(np.argmax(smooth))
    return float(0.5 * (edges[k] + edges[k + 1]))


def _peaks(samples: np.ndarray, split: float, nbins: int, pores_are_bright: bool):
    """Modes of the histogram on either side of ``split`` -> (air_peak, solid_peak)."""
    low = samples < split
    if not low.any() or low.all():
        return None, None
    p_low = _mode(samples[low], nbins, samples.min())
    p_high = _mode(samples[~low], nbins, samples.max())
    return (p_high, p_low) if pores_are_bright else (p_low, p_high)


def _noise_sigma(samples: np.ndarray, air_peak: float | None, pores_are_bright: bool) -> float | None:
    """Noise SD from the outer flank of the air peak (half-normal fit, robust to the
    partial-volume tail on the inner flank). None if the flank is clipped or too small."""
    if air_peak is None:
        return None
    outer = samples[samples > air_peak] if pores_are_bright else samples[samples < air_peak]
    if outer.size < 500:
        return None
    # The median distance is a rank statistic: clipping at the data range only moves the most
    # extreme samples, so the estimate holds until about half of the flank is clipped.
    edge = samples.max() if pores_are_bright else samples.min()
    if np.mean(outer == edge) > 0.45:
        return None
    sigma = 1.4826 * float(np.median(np.abs(outer - air_peak)))
    return sigma if sigma > 0 else None


def circle_planes(n_planes: int, n_slices: int = 16) -> np.ndarray:
    """Indices of the planes that :func:`detect_circle_mask` looks at."""
    return np.unique(np.linspace(0, n_planes - 1, min(n_planes, n_slices)).astype(int))


def detect_circle_mask(vol: np.ndarray, n_slices: int = 16) -> float | None:
    """Constant fill value outside the reconstruction circle, if there is one.

    Many reconstructions write one constant (often 0) outside the circle inscribed in
    each slice. Detected when the slice corners are (almost) all that one value while
    voxels just inside the circle, near the middle of each slice edge, are not. Air that
    is merely clipped to 0, or noise-free synthetic data, does not pass this test.
    """
    return circle_value_from_planes(vol[circle_planes(vol.shape[0], n_slices)])


def circle_value_from_planes(planes: np.ndarray) -> float | None:
    """:func:`detect_circle_mask` on the planes it samples, shape (k, Y, X)."""
    _, Y, X = planes.shape
    if Y < 32 or X < 32:
        return None
    corners = np.concatenate([planes[:, :2, :2].ravel(), planes[:, :2, -2:].ravel(),
                              planes[:, -2:, :2].ravel(), planes[:, -2:, -2:].ravel()])
    v = corners[0]
    if not np.isfinite(v) or np.mean(corners == v) < 0.95:
        return None
    k = max(3, int(0.03 * min(Y, X)))
    my, mx = Y // 2, X // 2
    inner = np.concatenate([planes[:, my, k], planes[:, my, X - 1 - k], planes[:, k, mx], planes[:, Y - 1 - k, mx]])
    if np.mean(inner == v) >= 0.5:
        return None
    return float(v)


def compute_threshold(
    vol: np.ndarray,
    method: str = "otsu",
    value: float | None = None,
    classes: int = 3,
    pores_are_bright: bool = False,
    nbins: int = 512,
    sample_size: int = 4_000_000,
    seed: int = 0,
    ignore_value: float | None = None,
) -> ThresholdResult:
    """Air/solid grey-level threshold, estimated from a random voxel sample.

    The whole field of view is used (not just the tablet) so that the surrounding
    air provides a clear reference peak.

    methods
      otsu       Otsu's two-class threshold (default)
      multiotsu  multi-Otsu with ``classes`` classes; the lowest threshold separates
                 air/pores from the least dense solid phase. Use when dense API and
                 light excipient give separate peaks.
      iso50      half-way between the air peak and the solid peak (ISO-50, common in
                 CT metrology)
      manual     ``value``
    ``ignore_value``: a grey value to leave out of the estimate, typically the constant
    that a reconstruction writes outside its reconstruction circle (often 0). If not
    given, such a circle mask is detected automatically (:func:`detect_circle_mask`).
    """
    samples = sample_values(vol, sample_size, seed)
    circle = detect_circle_mask(vol) if ignore_value is None else None
    return threshold_from_samples(samples, method, value, classes, pores_are_bright, nbins, ignore_value, circle)


def threshold_from_samples(
    samples: np.ndarray,
    method: str = "otsu",
    value: float | None = None,
    classes: int = 3,
    pores_are_bright: bool = False,
    nbins: int = 512,
    ignore_value: float | None = None,
    circle_value: float | None = None,
) -> ThresholdResult:
    """:func:`compute_threshold` on a voxel sample already drawn (``circle_value``: what
    :func:`detect_circle_mask` found, used when no ``ignore_value`` is given)."""
    from skimage.filters import threshold_multiotsu, threshold_otsu

    method = method.lower()
    if method not in THRESHOLD_METHODS:
        raise ValueError(f"threshold method must be one of {THRESHOLD_METHODS}")
    s = np.asarray(samples).astype(np.float64)
    s = s[np.isfinite(s)]
    notes: list[str] = []
    if ignore_value is None:
        ignore_value = circle_value
        if ignore_value is not None:
            notes.append(f"Voxels outside the reconstruction circle (constant grey value {ignore_value:g}) "
                         "were left out of the threshold estimate.")
            log.info(notes[-1])
    fit = s if ignore_value is None else s[s != ignore_value]
    if fit.size < 100 or np.ptp(fit) == 0:
        raise SegmentationError("The volume has (nearly) constant grey values; nothing to segment")
    counts, edges = np.histogram(s, bins=nbins)
    centers = 0.5 * (edges[1:] + edges[:-1])

    t_otsu = float(threshold_otsu(fit, nbins=nbins))
    if method == "otsu":
        t, all_t = t_otsu, [t_otsu]
    elif method == "multiotsu":
        all_t = [float(v) for v in threshold_multiotsu(fit, classes=classes, nbins=nbins)]
        t = all_t[-1] if pores_are_bright else all_t[0]
    elif method == "iso50":
        air, solid = _peaks(fit, t_otsu, nbins, pores_are_bright)
        if air is None:
            raise SegmentationError("iso50: could not find separate air and solid peaks")
        t = 0.5 * (air + solid)
        all_t = [t]
    else:  # manual
        if value is None:
            raise ValueError("threshold_method 'manual' needs threshold_value")
        t = float(value)
        all_t = [t]
    air, solid = _peaks(fit, t, nbins, pores_are_bright)
    noise = _noise_sigma(fit, air, pores_are_bright)

    result = ThresholdResult(method, t, all_t, air, solid, counts, centers, noise, notes, ignore_value)
    log.info("Threshold (%s): %.6g  [air peak %s, solid peak %s, CNR %s]", method, t,
             f"{air:.6g}" if air is not None else "n/a", f"{solid:.6g}" if solid is not None else "n/a",
             f"{result.cnr:.1f}" if result.cnr else "n/a")
    return result


def segment_tablet(
    vol: np.ndarray,
    threshold: float,
    pores_are_bright: bool = False,
    envelope_mode: str = "auto",
    closing_radius_vox: float = 5,
    min_pore_voxels: int = 8,
    ignore_value: float | None = None,
) -> Segmentation:
    """Split the volume into tablet envelope, pores and exterior.

    envelope_mode
      auto  segment the tablet from the surrounding air (whole tablet in the field of view)
      full  treat the whole (cropped) volume as sample - use for a region of interest
            cut from inside the tablet, or when a holder makes 'auto' fail
    Voxels equal to ``ignore_value`` (a reconstruction-circle mask) are never solid.
    """
    solid = (vol < threshold) if pores_are_bright else (vol > threshold)
    if ignore_value is not None:
        solid &= vol != ignore_value
    warnings: list[str] = []
    if envelope_mode == "full":
        envelope = np.ones(vol.shape, bool)
        exterior = None
    elif envelope_mode == "auto":
        tablet = largest_component(solid, connectivity=26)
        if not tablet.any():
            raise SegmentationError("No voxels above the threshold; check the threshold or pores_are_bright")
        envelope = fill_holes(binary_closing_ball(tablet, closing_radius_vox))
        del tablet
        exterior = ~envelope
        if touches_border(envelope):
            warnings.append(
                "The tablet envelope touches the edge of the volume: the tablet may be cut off by the "
                "field of view or crop, or a sample holder may be attached. Porosity of the visible part "
                "is still meaningful, but tablet volume, dimensions and density-based porosity are not."
            )
        if exterior.mean() < 0.02:
            warnings.append("Almost no air around the tablet was found. If this is a region of "
                            "interest inside the tablet, use envelope_mode 'full'.")
    else:
        raise ValueError("envelope_mode must be 'auto' or 'full'")

    pores = envelope & ~solid
    del solid
    removed = 0
    if min_pore_voxels > 1:
        n_before = int(np.count_nonzero(pores))
        pores = remove_small_components(pores, min_pore_voxels, connectivity=26)
        removed = n_before - int(np.count_nonzero(pores))
    n_env = int(np.count_nonzero(envelope))
    phi = np.count_nonzero(pores) / max(n_env, 1)
    if phi > 0.6:
        warnings.append(f"Porosity of {phi:.0%} is implausibly high for a tablet; check the threshold "
                        "(QC histogram) and pores_are_bright.")
    for w in warnings:
        log.warning(w)
    return Segmentation(envelope=envelope, pores=pores, exterior=exterior,
                        removed_pore_voxels=removed, warnings=warnings)


def threshold_sensitivity(
    vol: np.ndarray,
    envelope: np.ndarray,
    thr: ThresholdResult,
    steps=(-0.10, -0.05, 0.0, 0.05, 0.10),
    pores_are_bright: bool = False,
    min_pore_voxels: int = 1,
) -> list[dict]:
    """Porosity at shifted thresholds, with the envelope held fixed.

    Each step moves the threshold by a fraction of the air-to-solid peak separation;
    positive steps move it towards the solid peak, i.e. classify more voxels as pore.
    CT porosity is often strongly threshold-dependent - report this range.

    Pores are found as in :func:`segment_tablet`: voxels on the pore side of the
    threshold inside the envelope, then clusters smaller than ``min_pore_voxels``
    (26-connected) dropped. Pass the same ``min_pore_voxels`` as the segmentation so
    the step-0 value equals the reported total porosity.
    """
    if thr.air_peak is None or thr.solid_peak is None:
        return []
    sep = thr.solid_peak - thr.air_peak
    ts = [thr.value + float(d) * sep for d in steps]
    counts = np.zeros(len(ts), np.int64)
    n_env = int(np.count_nonzero(envelope))
    if min_pore_voxels > 1:
        pore = np.empty(vol.shape, bool)
        for i, t in enumerate(ts):
            for z0, z1 in slab_ranges(vol.shape[0], 16):
                v = vol[z0:z1]
                # same rule as segment_tablet: pore = envelope & ~solid
                solid = (v < t) if pores_are_bright else (v > t)
                np.logical_and(envelope[z0:z1], ~solid, out=pore[z0:z1])
            counts[i] = int(np.count_nonzero(remove_small_components(pore, min_pore_voxels, connectivity=26)))
    else:
        for z0, z1 in slab_ranges(vol.shape[0], 16):
            v, e = vol[z0:z1], envelope[z0:z1]
            for i, t in enumerate(ts):
                solid = (v < t) if pores_are_bright else (v > t)
                counts[i] += int(np.count_nonzero(e & ~solid))
    return [
        {"step_fraction_of_peak_separation": float(d), "threshold": float(t),
         "porosity_percent": float(100.0 * c / max(n_env, 1))}
        for d, t, c in zip(steps, ts, counts)
    ]


_DEFAULT_PHASE_META = {
    "powder_low": ("Low-density powder", "Low-ρ powder", "#0284C7"),
    "powder_med": ("Medium-density powder", "Med-ρ powder", "#059669"),
    "powder_high": ("High-density powder", "High-ρ powder", "#7C3AED"),
}


def resolve_solid_phases(cfg, thr: ThresholdResult) -> list[dict] | None:
    """Return normalized multi-phase solid density specs (2+ solid phases) if configured or Multi-Otsu."""
    raw = getattr(cfg, "solid_phases", None)
    if raw and isinstance(raw, list) and len(raw) >= 2:
        out = []
        for idx, item in enumerate(raw):
            pid = str(item.get("id") or f"powder_{idx}")
            d_lbl, d_short, d_hex = _DEFAULT_PHASE_META.get(pid, (f"Solid phase {idx + 1}", f"Phase {idx + 1}", "#059669"))
            lo = item.get("min")
            hi = item.get("max")
            out.append({
                "id": pid,
                "label": str(item.get("label") or d_lbl),
                "short_label": str(item.get("short_label") or d_short),
                "hex": str(item.get("hex") or d_hex),
                "min": None if lo is None else float(lo),
                "max": None if hi is None else float(hi),
            })
        # Ensure internal cuts are sorted in increasing grey-value order
        cuts = [p["max"] for p in out[:-1]]
        if all(c is not None and np.isfinite(c) for c in cuts) and cuts == sorted(cuts):
            return out
        return None
    if thr is not None and thr.method == "multiotsu" and len(thr.thresholds) >= 2:
        # Internal cuts between solid phases (excluding the air/solid cut)
        inner = list(thr.thresholds[:-1]) if cfg.pores_are_bright else list(thr.thresholds[1:])
        if not inner:
            return None
        ids = ["powder_low", "powder_high"] if len(inner) == 1 else ["powder_low", "powder_med", "powder_high"][:len(inner) + 1]
        if cfg.pores_are_bright:
            ids = list(reversed(ids))
        out = []
        for k, pid in enumerate(ids):
            d_lbl, d_short, d_hex = _DEFAULT_PHASE_META.get(pid, (f"Solid phase {k + 1}", f"Phase {k + 1}", "#059669"))
            lo = None if k == 0 else float(inner[k - 1])
            hi = None if k == len(ids) - 1 else float(inner[k])
            out.append({"id": pid, "label": d_lbl, "short_label": d_short, "hex": d_hex, "min": lo, "max": hi})
        return out
    return None


def assign_solid_phase_codes(grey: np.ndarray, solid_mask: np.ndarray, phases: list[dict],
                             base_code: int = 4) -> np.ndarray:
    """Assign uint8 phase codes (base_code .. base_code+K-1) to solid voxels using ordered cuts."""
    out = np.zeros(solid_mask.shape, dtype=np.uint8)
    if not phases or not np.any(solid_mask):
        return out
    cuts = np.asarray([float(p["max"]) for p in phases[:-1]], dtype=np.float64)
    vals = grey[solid_mask]
    idx = np.searchsorted(cuts, vals, side="right").astype(np.uint8)
    out[solid_mask] = np.uint8(base_code) + idx
    return out


def classify_solid_phases(vol_read, solid_read, shape: tuple[int, int, int], phases: list[dict],
                          voxel_size_um: float, n_envelope: int, chunk: int = 32) -> dict:
    """Compute exact 3D volume fractions and mean grey values per solid density phase (slab-by-slab)."""
    Z = int(shape[0])
    k_n = len(phases)
    cuts = np.asarray([float(p["max"]) for p in phases[:-1]], dtype=np.float64)
    counts = np.zeros(k_n, dtype=np.int64)
    gsums = np.zeros(k_n, dtype=np.float64)
    for z0, z1 in slab_ranges(Z, chunk):
        v = vol_read(z0, z1)
        s = solid_read(z0, z1)
        if not np.any(s):
            continue
        vals = np.asarray(v[s], dtype=np.float64)
        idx = np.searchsorted(cuts, vals, side="right")
        for k in range(k_n):
            m = idx == k
            c = int(np.count_nonzero(m))
            if c:
                counts[k] += c
                gsums[k] += float(vals[m].sum())
    n_solid = int(counts.sum())
    vox_mm3 = (float(voxel_size_um) / 1000.0) ** 3
    rows = []
    for k, p in enumerate(phases):
        c = int(counts[k])
        rows.append({
            "id": p["id"],
            "label": p["label"],
            "short_label": p["short_label"],
            "hex": p["hex"],
            "code": 4 + k,
            "min": p["min"],
            "max": p["max"],
            "voxels": c,
            "volume_mm3": float(c * vox_mm3),
            "tablet_percent": float(100.0 * c / max(int(n_envelope), 1)),
            "solid_percent": float(100.0 * c / max(n_solid, 1)),
            "mean_grey": float(gsums[k] / c) if c else None,
        })
    return {"cuts": [float(x) for x in cuts], "phases": rows}

