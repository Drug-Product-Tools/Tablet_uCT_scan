"""End-to-end analysis: load -> denoise -> threshold -> segment -> porosity -> network -> outputs."""

from __future__ import annotations

import json
import logging
import platform
import time
from dataclasses import dataclass, field
from datetime import datetime, timezone
from pathlib import Path

import numpy as np
import pandas as pd
from scipy import ndimage as ndi

from . import __version__
from ._utils import edt, jsonable, step
from .config import Config
from .io import VolumeMeta, load_volume, save_tiff_stack
from .porosity import (TabletGeometry, density_porosity, percolation_through_thickness,
                       pore_size_distribution, porosity_metrics, porosity_profiles, tablet_geometry)
from .segment import (Segmentation, ThresholdResult, classify_solid_phases, compute_threshold,
                      resolve_solid_phases, segment_tablet, threshold_sensitivity)

log = logging.getLogger("tabpore")


@dataclass
class AnalysisResult:
    config: Config
    meta: VolumeMeta | None
    voxel_size_um: float
    voxel_units: bool                     # True if lengths are in voxels (no voxel size known)
    threshold: ThresholdResult
    segmentation: Segmentation
    open_mask: np.ndarray
    geometry: TabletGeometry
    porosity: dict
    percolation: dict
    sensitivity: list
    profiles: pd.DataFrame
    psd: pd.DataFrame | None = None
    psd_summary: dict = field(default_factory=dict)
    density: dict | None = None
    network: object | None = None         # PoreNetwork
    volume: np.ndarray | None = None      # the (denoised) grey volume, for QC figures
    runtime_s: float = 0.0
    warnings: list = field(default_factory=list)
    preprocessing: dict = field(default_factory=dict)
    labels: object | None = None          # low-memory mode: label volume (0 outside, 1 solid, 2 open, 3 closed)
    work: object | None = None            # low-memory mode: the work folder holding it
    memory: dict = field(default_factory=dict)
    solid_phases: dict | None = None      # multi-phase powder density breakdown (optional)

    def summary(self, sample: str | None = None) -> dict:
        tablet = self.geometry.to_dict(self.voxel_size_um)
        tablet["touches_volume_border"] = any("touches the edge" in w for w in self.segmentation.warnings)
        rv = self.config.closing_vox(None if self.voxel_units else self.voxel_size_um)
        tablet["envelope_closing_radius_vox"] = rv
        tablet["envelope_closing_radius_um"] = None if self.voxel_units else rv * self.voxel_size_um
        out = {
            "sample": sample,
            "tabpore_version": __version__,
            "created_utc": datetime.now(timezone.utc).isoformat(timespec="seconds"),
            "voxel_size_um": None if self.voxel_units else self.voxel_size_um,
            "units_note": "lengths in voxels (voxel size unknown)" if self.voxel_units else "µm, mm",
            "input": self.meta.to_dict() if self.meta else None,
            "analysed_shape_zyx": list(self.segmentation.envelope.shape),
            "preprocessing": self.preprocessing,
            "threshold": self.threshold.to_dict(),
            "tablet": tablet,
            "porosity": self.porosity,
            "solid_phases": self.solid_phases,
            "percolation": self.percolation,
            "threshold_sensitivity": self.sensitivity,
            "pore_size_local_thickness": self.psd_summary or None,
            "density_porosity": self.density,
            "network": self.network.stats if self.network is not None else None,
            "warnings": self.warnings,
            "runtime_s": round(self.runtime_s, 1),
            "memory": {"mode": "low-memory (slabs)" if self.labels is not None else "in memory", **self.memory},
            "software": _versions(),
            "config": self.config.to_dict(),
        }
        return jsonable(out)


def _physical_memory_gb() -> float | None:
    import os

    try:
        return os.sysconf("SC_PAGE_SIZE") * os.sysconf("SC_PHYS_PAGES") / 1e9
    except (ValueError, OSError, AttributeError):  # e.g. Windows
        return None


def _versions() -> dict:
    from importlib.metadata import PackageNotFoundError, version

    out = {"python": platform.python_version()}
    for pkg in ("numpy", "scipy", "scikit-image", "porespy", "tifffile", "edt"):
        try:
            out[pkg] = version(pkg)
        except PackageNotFoundError:
            out[pkg] = None
    return out


# denoise='auto' rules, calibrated on synthetic tablets (README, "Choosing the filter"):
# (minimum contrast-to-noise ratio, filter, parameters)
# Contrast-to-noise cut-offs for denoise="auto". Calibrated on phantoms with white noise, then the
# Gaussian/median cut-off was moved from 4 to 2 after the comparison with published Dragonfly results on
# real SLS tablet scans (README, "Literature validation"): at a measured CNR of 3.2-3.9 the median filter erased
# small pores and read 2.8-3.4 points low, while the Gaussian came within 0.1-0.6 points. Real CT noise is
# spatially correlated, so the per-voxel CNR understates how well pores of a few voxels stand out.
AUTO_DENOISE_RULES = ((8.0, "none", {}), (2.0, "gaussian", {"sigma": 0.5}), (0.0, "median", {"size": 3}))


# Peak memory of the in-memory pipeline, bytes per voxel (measured): segmentation and metrics,
# and what each network method adds.
BYTES_PER_VOXEL = {"base": 25, "streams": 8, "snow": 80}


def in_memory_need_gb(n_voxels: int, cfg: Config) -> float:
    extra = BYTES_PER_VOXEL[cfg.network_method] if cfg.network else 0
    return n_voxels * (BYTES_PER_VOXEL["base"] + extra) / 1e9


def use_low_memory(cfg: Config, shape) -> bool:
    """Whether to run in slabs: as configured, or (auto) when the in-memory pipeline would
    need more than 70 % of the installed memory."""
    if cfg.low_memory is True or cfg.low_memory is False:
        return bool(cfg.low_memory)
    need = in_memory_need_gb(int(np.prod(shape)), cfg)
    ram = _physical_memory_gb()
    if ram and need > 0.7 * ram:
        log.info("The scan would need ~%.0f GB in memory (%.0f GB installed): using low-memory mode", need, ram)
        return True
    return False


def choose_filter(cnr: float | None) -> tuple[str, dict, str]:
    """Filter for denoise='auto' from the contrast-to-noise ratio of the raw volume."""
    if cnr is None:
        return "median", {"size": 3}, "auto: noise could not be measured, conservative median 3"
    for lo, method, params in AUTO_DENOISE_RULES:
        if cnr >= lo:
            return method, dict(params), f"auto: contrast-to-noise ratio {cnr:.1f}"
    return "median", {"size": 3}, f"auto: contrast-to-noise ratio {cnr:.1f}"


def preprocess(vol: np.ndarray, cfg: Config) -> tuple[np.ndarray, dict]:
    """Denoise as configured; returns the filtered volume and a description of what was done."""
    info: dict = {}
    if cfg.denoise == "auto":
        raw = compute_threshold(vol, "otsu", pores_are_bright=cfg.pores_are_bright, seed=cfg.seed,
                                ignore_value=cfg.ignore_value)
        if cfg.envelope_mode == "full":
            # An ROI contains no air, so the noise estimate (taken from the air peak) is unreliable; on real
            # data it came out at CNR 0.8-3 for a block that actually had CNR ~14 and triggered a median
            # filter that shrinks small pores. Use the middle option and say so.
            method, params = "gaussian", {"sigma": 0.5}
            why = "auto: ROI mode has no air to measure noise from, using gaussian 0.5 (set denoise explicitly to override)"
            log.warning("Noise cannot be measured in ROI mode (--envelope full); using a gaussian filter, sigma 0.5. "
                        "Set --denoise to override.")
        else:
            method, params, why = choose_filter(raw.cnr)
        info["raw_contrast_to_noise"] = raw.cnr
    else:
        method = cfg.denoise
        params = {"size": int(cfg.median_size)} if method == "median" else (
            {"sigma": float(cfg.gaussian_sigma)} if method == "gaussian" else {})
        why = "configured"
    if method == "median" and params["size"] > 1:
        out = ndi.median_filter(vol, size=params["size"])
    elif method == "gaussian" and params["sigma"] > 0:
        out = ndi.gaussian_filter(vol.astype(np.float32, copy=False), sigma=params["sigma"])
    else:
        out = vol
    info.update({"filter": method, **params, "selected": why})
    log.info("Denoising: %s %s (%s)", method, params or "", why)
    return out, info


def analyze(volume: np.ndarray, config: Config | None = None, *, meta: VolumeMeta | None = None,
            voxel_size_um: float | None = None) -> AnalysisResult:
    """Run the full analysis on a (z, y, x) grey-value volume already in memory."""
    cfg = config or Config()
    t0 = time.perf_counter()
    if volume.ndim != 3:
        raise ValueError(f"expected a 3D volume, got shape {volume.shape}")
    if use_low_memory(cfg, volume.shape):
        from .io import ArraySource
        from .lowmem import analyze_lowmem

        return analyze_lowmem(ArraySource(volume, meta), cfg, meta=meta, voxel_size_um=voxel_size_um,
                              workdir=cfg.workdir)
    # meta comes from load_volume and already includes any user override and the binning factor,
    # so it must win over cfg.voxel_size_um, which is the *source* voxel size.
    vs = voxel_size_um or (meta.voxel_size_um if meta else None) or cfg.voxel_size_um
    voxel_units = vs is None
    if voxel_units:
        log.warning("Voxel size unknown: all lengths are reported in voxels.")
        vs = 1.0
    n = volume.size
    need_gb = in_memory_need_gb(n, cfg)
    log.info("Volume %s (%.0f M voxels); expect a peak memory use of up to ~%.1f GB",
             volume.shape, n / 1e6, need_gb)
    ram_gb = _physical_memory_gb()
    if ram_gb and need_gb > 0.8 * ram_gb:
        log.warning("This may need more memory than the %.0f GB installed. Use low_memory: true (same "
                    "results in slabs), bin_factor 2 (8x less), or cropping.", ram_gb)
    warnings: list[str] = []

    with step("1/6 Denoising"):
        vol, prep = preprocess(np.ascontiguousarray(volume), cfg)
    with step("2/6 Thresholding"):
        thr = compute_threshold(vol, cfg.threshold_method, cfg.threshold_value, cfg.multiotsu_classes,
                                cfg.pores_are_bright, seed=cfg.seed, ignore_value=cfg.ignore_value)
    with step("3/6 Segmenting tablet and pores"):
        seg = segment_tablet(vol, thr.value, cfg.pores_are_bright, cfg.envelope_mode,
                             cfg.closing_vox(None if voxel_units else vs), cfg.min_pore_voxels, thr.ignore_value)
        warnings += seg.warnings
    full = cfg.envelope_mode == "full"
    with step("4/6 Porosity metrics"):
        geom = tablet_geometry(seg.envelope, cfg.compression_axis, cfg.seed, full_mode=full)
        depth = None if full else edt(seg.envelope)
        shell = cfg.shell_vox(None if voxel_units else vs)
        porosity, open_mask = porosity_metrics(seg, vs, depth, shell, cfg.connectivity)
        profiles = porosity_profiles(seg.pores, seg.envelope, geom, vs, depth, cfg.profile_bins)
        perc = percolation_through_thickness(seg.pores, seg.envelope, geom, depth, shell, cfg.connectivity)
        sens = threshold_sensitivity(vol, seg.envelope, thr, cfg.sensitivity_steps, cfg.pores_are_bright,
                                     min_pore_voxels=cfg.min_pore_voxels)
        del depth
        density = None
        if cfg.tablet_mass_mg is not None:
            env_mm3 = geom.envelope_voxels * (vs / 1000.0) ** 3
            density = density_porosity(env_mm3, cfg.tablet_mass_mg, cfg.true_density_g_cm3,
                                       porosity["total_percent"])
            if any("touches the edge" in w for w in seg.warnings):
                warnings.append("Density-based porosity is unreliable: the tablet is not fully inside the volume.")
            if voxel_units:
                warnings.append("Density-based porosity needs the voxel size; ignore it.")
    psd, psd_summary = None, {}
    if cfg.psd:
        with step("5/6 Pore size distribution (local thickness)"):
            psd, psd_summary = pore_size_distribution(seg.pores, vs, cfg.psd_sizes)
    network = None
    if cfg.network:
        env_mm3 = geom.envelope_voxels * (vs / 1000.0) ** 3
        if cfg.network_method == "snow":
            with step("6/6 Pore network extraction (SNOW)"):
                from .network import extract_network

                network = extract_network(seg.pores, vs, seg.exterior, geom, cfg.snow_sigma, cfg.snow_r_max,
                                          envelope_volume_mm3=env_mm3, parallel=cfg.network_parallel)
        else:
            with step("6/6 Pore network (centrelines)"):
                from .lowmem import _fluid
                from .streams import extract_streams

                labels = label_volume(seg.envelope, seg.pores, open_mask)
                depth = None if full else edt(seg.envelope)
                network = extract_streams(labels, vs, depth=depth, prune=cfg.stream_prune, ingress=cfg.ingress,
                                          fluid=_fluid(cfg), envelope_volume_mm3=env_mm3)
                del labels, depth
    sp_spec = resolve_solid_phases(cfg, thr)
    solid_phases = None
    if sp_spec:
        solid_phases = classify_solid_phases(
            lambda a, b: vol[a:b], lambda a, b: seg.envelope[a:b] & ~seg.pores[a:b],
            vol.shape, sp_spec, vs, geom.envelope_voxels,
        )
    res = AnalysisResult(cfg, meta, vs, voxel_units, thr, seg, open_mask, geom, porosity, perc, sens,
                         profiles, psd, psd_summary, density, network, vol,
                         time.perf_counter() - t0, warnings, prep, solid_phases=solid_phases)
    log.info("Porosity %.2f %% (core %.2f %%, open %.2f %%, closed %.2f %%) in %.1f s",
             porosity["total_percent"], porosity["core_percent"], porosity["open_percent"],
             porosity["closed_percent"], res.runtime_s)
    return res


def label_volume(envelope: np.ndarray, pores: np.ndarray, open_mask: np.ndarray) -> np.ndarray:
    """One uint8 volume: 0 outside, 1 solid, 2 open pore, 3 closed pore."""
    lab = envelope.astype(np.uint8)
    lab[pores] = 3
    lab[open_mask] = 2
    return lab


# ----------------------------------------------------------------------------- outputs

def _fmt(v, nd=2, unit=""):
    if v is None or (isinstance(v, float) and not np.isfinite(v)):
        return "n/a"
    return f"{v:.{nd}f}{unit}"


def summary_lines(res: AnalysisResult, sample: str) -> list[str]:
    p, g = res.porosity, res.geometry.to_dict(res.voxel_size_um)
    L = "vox" if res.voxel_units else "µm"
    lines = [f"Sample: {sample}",
             f"  Voxel size            : {'unknown (voxel units)' if res.voxel_units else f'{res.voxel_size_um:g} µm'}",
             f"  Denoising             : {res.preprocessing.get('filter', 'n/a')} "
             f"({res.preprocessing.get('selected', '')})",
             f"  Threshold ({res.threshold.method:9s}): {res.threshold.value:.6g}"
             + (f"  (contrast-to-noise {res.threshold.cnr:.1f})" if res.threshold.cnr else "")]
    if res.config.envelope_mode == "auto" and not res.voxel_units:
        lines.append(f"  Tablet                : {g['envelope_volume_mm3']:.2f} mm³, thickness "
                     f"{g['thickness_mm']:.3f} mm, diameter {g['diameter_mm']:.3f} mm")
    lines += [f"  Porosity, total       : {_fmt(p['total_percent'])} %",
              f"  Porosity, core        : {_fmt(p['core_percent'])} %  (outer {p['shell_excluded_um']:g} {L} excluded)",
              f"  Open / closed         : {_fmt(p['open_percent'])} % / {_fmt(p['closed_percent'])} %  "
              f"({p['n_closed_pores']} closed pores)"]
    if res.solid_phases and res.solid_phases.get("phases"):
        parts = [f"{ph['label']} {ph['tablet_percent']:.2f} %" for ph in res.solid_phases["phases"]]
        lines.append(f"  Powder phases         : {' · '.join(parts)}  (of tablet)")
    if res.sensitivity:
        vals = [s["porosity_percent"] for s in res.sensitivity]
        lines.append(f"  Threshold sensitivity : {min(vals):.2f} - {max(vals):.2f} %")
    pc = res.percolation
    lines.append(f"  Through-thickness     : {'percolates' if pc['percolates'] else 'does not percolate'}"
                 f" ({100 * pc['percolating_fraction_of_pores']:.0f} % of core pore volume in spanning clusters)")
    if res.psd_summary:
        s = res.psd_summary
        lines.append(f"  Pore thickness        : mean {s['mean_thickness_um']:.3g}, D10/D50/D90 "
                     f"{s['d10_um']:.3g}/{s['d50_um']:.3g}/{s['d90_um']:.3g} {L}")
    if res.density:
        d = res.density
        lines.append(f"  Total porosity (mass) : {d['total_porosity_percent']:.2f} %  "
                     f"(sub-resolution {d.get('sub_resolution_porosity_percent', float('nan')):.2f} %)")
    if res.network is not None:
        s = res.network.stats
        if "n_channels" in s:
            lines.append(f"  Channel network       : {s['n_channels']} channels, {s['total_length_mm']:.1f} mm "
                         f"({s['open_length_percent']:.0f} % open), {s['n_junctions']} junctions")
            ing = s.get("ingress")
            if ing:
                lines.append(f"  Water model           : half the resolved open pore volume after {ing['t50_s']:.3g} s, "
                             f"90 % after {ing['t90_s']:.3g} s (illustration, not a wetting time: see report.md)")
        else:
            lines.append(f"  Network               : {s['n_pores']} pores, {s['n_throats']} throats, "
                         f"mean coordination {s['mean_coordination']:.2f}")
    if res.memory.get("peak_gb"):
        lines.append(f"  Peak memory           : {res.memory['peak_gb']:.1f} GB "
                     f"({'low-memory mode' if res.labels is not None else 'in memory'})")
    return lines


def _report_md(res: AnalysisResult, sample: str, figures: dict) -> str:
    md = [f"# Porosity report: {sample}", "", "```", *summary_lines(res, sample), "```", ""]
    if res.warnings:
        md += ["## Warnings", "", *[f"- {w}" for w in res.warnings], ""]
    for title, name in (("Threshold", "qc_histogram"), ("Segmentation", "qc_slices"),
                        ("Porosity profiles", "qc_profiles"), ("Pore size", "qc_psd"),
                        ("Pore network", "network_overview")):
        if name in figures:
            md += [f"## {title}", "", f"![{title}](figures/{figures[name].name})", ""]
    net = res.network
    if net is not None and (getattr(net, "stats", None) or {}).get("ingress"):
        from .ingress_notes import as_markdown, run_markdown

        md += [as_markdown(level=2, run_text=run_markdown(net.stats, getattr(net, "uptake", None)))]
    md += ["All values: `summary.json`. Definitions: see the tabpore README.", ""]
    return "\n".join(md)


def save_results(res: AnalysisResult, out_dir: str | Path, sample: str = "sample") -> dict:
    """Write summary.json, CSV tables, QC figures, network files and report.md."""
    out = Path(out_dir)
    out.mkdir(parents=True, exist_ok=True)
    cfg = res.config
    summary = res.summary(sample)
    (out / "summary.json").write_text(json.dumps(summary, indent=2, ensure_ascii=False))
    res.profiles.to_csv(out / "profiles.csv", index=False)
    if res.solid_phases and res.solid_phases.get("phases"):
        pd.DataFrame(res.solid_phases["phases"]).to_csv(out / "phases.csv", index=False)
    if res.sensitivity:
        pd.DataFrame(res.sensitivity).to_csv(out / "threshold_sensitivity.csv", index=False)
    if res.psd is not None:
        res.psd.to_csv(out / "pore_size_distribution.csv", index=False)

    figures: dict[str, Path] = {}
    if cfg.figures:
        from . import visualize as viz

        fdir = out / "figures"
        try:
            figures["qc_histogram"] = viz.plot_histogram(res.threshold, res.sensitivity, fdir / "qc_histogram.png")
            figures["qc_slices"] = viz.plot_slices(res.volume, res.segmentation.envelope, res.segmentation.pores,
                                                   res.open_mask, res.geometry.centroid_vox, res.voxel_size_um,
                                                   fdir / "qc_slices.png")
            figures["qc_profiles"] = viz.plot_profiles(res.profiles, res.porosity["total_percent"],
                                                       fdir / "qc_profiles.png")
            if res.psd is not None and len(res.psd):
                figures["qc_psd"] = viz.plot_psd(res.psd, res.psd_summary, fdir / "qc_psd.png")
            if res.network is not None:
                if hasattr(res.network, "channels"):
                    figures["network_overview"] = viz.plot_streams(res.network, fdir / "network_overview.png")
                else:
                    figures["network_overview"] = viz.plot_network(res.network, fdir / "network_overview.png")
        except Exception as exc:  # figures must never lose the numbers
            log.exception("Could not draw all QC figures: %s", exc)
    if res.network is not None:
        if hasattr(res.network, "channels"):
            from .streams import save_streams

            save_streams(res.network, out / "network", html=cfg.html, plotlyjs=cfg.html_plotlyjs,
                         title=f"Pore channel network: {sample}")
        else:
            from .network import save_network

            save_network(res.network, out / "network", html=cfg.html, plotlyjs=cfg.html_plotlyjs,
                         title=f"Pore network: {sample}")
    if cfg.export_masks:
        mdir = out / "masks"
        mdir.mkdir(exist_ok=True)
        vs = None if res.voxel_units else res.voxel_size_um
        save_tiff_stack(mdir / "envelope.tif", res.segmentation.envelope, vs)
        save_tiff_stack(mdir / "pores.tif", res.segmentation.pores, vs)
        save_tiff_stack(mdir / "open_pores.tif", res.open_mask, vs)
    (out / "report.md").write_text(_report_md(res, sample, figures), encoding="utf-8")
    return summary


def run(input_path: str | Path, out_dir: str | Path, config: Config | None = None, sample: str | None = None,
        **load_kwargs) -> AnalysisResult:
    """Load a scan, analyse it and write all outputs to ``out_dir``."""
    from .io import VolumeSource
    from .lowmem import PeakMemory

    cfg = config or Config()
    input_path = Path(input_path)
    sample = sample or (input_path.name if input_path.is_dir() else input_path.stem)
    src = VolumeSource(input_path, voxel_size_um=cfg.voxel_size_um, crop=cfg.crop, bin_factor=cfg.bin_factor,
                       **load_kwargs)
    with PeakMemory() as mem:
        try:  # the source stays open until the outputs are written: QC figures may read planes from it
            if use_low_memory(cfg, src.shape):
                from .lowmem import analyze_lowmem

                res = analyze_lowmem(src, cfg, meta=src.meta, workdir=cfg.workdir or Path(out_dir) / "_work")
            else:
                src.close()
                with step("Loading volume"):
                    vol, meta = load_volume(input_path, voxel_size_um=cfg.voxel_size_um, crop=cfg.crop,
                                            bin_factor=cfg.bin_factor, **load_kwargs)
                res = analyze(vol, cfg.updated(low_memory=False), meta=meta)
                res.config = cfg
                del vol
            res.memory["peak_gb"] = round(mem.peak_gb, 2) if mem.known else None
            with step("Writing outputs"):
                save_results(res, out_dir, sample)
            if cfg.viewer_data:
                with step("Preparing the viewer"):
                    try:
                        from .viewer_data import export_viewer

                        export_viewer(res, Path(out_dir) / "viewer", sample)
                    except Exception as exc:  # the numbers are already written
                        log.exception("Could not write the viewer data: %s", exc)
                        res.warnings.append(f"Viewer data could not be written: {exc}")
        finally:
            src.close()
    if res.work is not None:
        res.work.close()
    return res


def _flatten(d: dict, prefix: str = "") -> dict:
    out = {}
    for k, v in d.items():
        key = f"{prefix}{k}"
        if isinstance(v, dict):
            out.update(_flatten(v, key + "."))
        elif isinstance(v, list):
            continue
        else:
            out[key] = v
    return out


def batch(inputs, out_dir: str | Path, config: Config | None = None, sample_table: str | Path | None = None,
          **load_kwargs) -> pd.DataFrame:
    """Analyse several scans; one sub-folder per sample plus batch_summary.csv.

    ``sample_table``: optional CSV with columns sample, tablet_mass_mg, true_density_g_cm3
    (sample = folder name or file stem) for density-based total porosity.
    """
    cfg = config or Config()
    out = Path(out_dir)
    out.mkdir(parents=True, exist_ok=True)
    table = pd.read_csv(sample_table).set_index("sample") if sample_table else None
    rows = []
    for inp in inputs:
        p = Path(inp)
        name = p.name if p.is_dir() else p.stem
        c = cfg
        if table is not None and name in table.index:
            r = table.loc[name]
            c = cfg.updated(tablet_mass_mg=float(r["tablet_mass_mg"]),
                            true_density_g_cm3=float(r["true_density_g_cm3"]))
        log.info("=== %s ===", name)
        try:
            res = run(p, out / name, c, sample=name, **load_kwargs)
            if cfg.denoise == "auto":
                # one filter for the whole study, so that differences between samples
                # are not caused by a different automatic choice
                f = res.preprocessing
                cfg = cfg.updated(denoise=f["filter"], median_size=f.get("size"), gaussian_sigma=f.get("sigma"))
                log.info("Using '%s' (chosen automatically for %s) for all remaining samples", f["filter"], name)
            row = _flatten({k: v for k, v in res.summary(name).items() if k not in ("config", "software", "input")})
            rows.append(row)
            del res
        except Exception as exc:
            log.error("%s failed: %s", name, exc)
            rows.append({"sample": name, "error": str(exc)})
    df = pd.DataFrame(rows)
    df.to_csv(out / "batch_summary.csv", index=False)
    return df
