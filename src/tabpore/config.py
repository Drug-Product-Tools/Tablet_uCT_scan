"""Analysis settings: defaults, YAML loading and validation."""

from __future__ import annotations

from dataclasses import asdict, dataclass, field, fields
from pathlib import Path

from .segment import THRESHOLD_METHODS

DEFAULT_CONFIG_YAML = """\
# tabpore analysis settings. Command-line options override these values.

# --- input ------------------------------------------------------------------
voxel_size_um: null        # voxel edge length in µm; null = read from metadata (SkyScan .log, ImageJ TIFF, .mhd)
crop: null                 # [z0, z1, y0, y1, x0, x1] in source voxels, end exclusive; null = whole volume
bin_factor: 1              # average b x b x b blocks while loading (2 = 8x less memory, 2x larger voxels)

# --- preprocessing ------------------------------------------------------------
denoise: auto              # auto | median | gaussian | none. auto picks from the measured contrast-to-noise
                           # ratio (CNR): >= 8 none, 2-8 gaussian sigma 0.5, < 2 median 3 (see README)
median_size: 3             # median filter width (voxels)
gaussian_sigma: 0.5        # Gaussian filter sigma (voxels)

# --- segmentation -------------------------------------------------------------
threshold_method: otsu     # otsu | multiotsu | iso50 | manual
threshold_value: null      # grey value, used only when threshold_method is manual
multiotsu_classes: 3       # classes for multiotsu (lowest threshold separates air from solid)
ignore_value: null         # grey value to ignore, e.g. 0 written outside the reconstruction circle
pores_are_bright: false    # true if pores/air are brighter than the solid (inverted data)
envelope_mode: auto        # auto = find the tablet in air; full = whole volume is sample (ROI inside a tablet)
closing_radius_um: 100     # ball radius closing the tablet outline; surface pores narrower than ~2x this
                           # count as pores. A length, so the envelope does not change with the scan resolution
closing_radius_vox: null   # the same in voxels; overrides closing_radius_um (used when the voxel size is unknown: 5)
min_pore_voxels: 8         # pore clusters smaller than this are treated as noise (solid)
connectivity: 6            # 6 (face) or 26 (face/edge/corner) for open/closed pores and percolation

# --- porosity analysis --------------------------------------------------------
shell_exclusion_um: 100    # outer layer left out of 'core' porosity and percolation (surface roughness)
shell_exclusion_vox: null  # the same in voxels; overrides shell_exclusion_um (used when the voxel size is unknown: 5)
compression_axis: auto     # auto | 0 | 1 | 2 (array axis; 0 = slice direction)
profile_bins: 40           # bins for axial, radial and depth profiles
sensitivity_steps: [-0.1, -0.05, 0.0, 0.05, 0.1]  # threshold shifts, fractions of the air-solid peak gap
psd: true                  # local-thickness pore size distribution
psd_sizes: 25              # number of radii evaluated for local thickness

# --- total porosity from density (optional) ---------------------------------------
tablet_mass_mg: null       # tablet mass
true_density_g_cm3: null   # true (skeletal) density, e.g. from helium pycnometry

# --- memory ---------------------------------------------------------------------
low_memory: auto           # auto | true | false. true processes the scan in slabs of z-planes (same results,
                           # a few GB of memory for any scan size); auto switches it on when the scan would
                           # need more than 70 % of the installed memory in one piece
memory_limit_gb: null      # working memory for the slabs in low-memory mode (default 2 GB)
workdir: null              # folder for the intermediate volumes in low-memory mode (default: <output>/_work)
keep_workdir: false        # keep them (labels.npy: 0 outside, 1 solid, 2 open pore, 3 closed pore)

# --- pore network ---------------------------------------------------------------
network: true              # extract the 3D pore network
network_method: streams    # streams = channels along the pore centrelines, for liquid ingress (default);
                           # snow = pore bodies joined by throats (PoreSpy SNOW, ball-and-stick, in memory only)
stream_prune: 1.0          # drop dead-end spurs no longer than this x the radius of their junction
ingress: true              # illustrative water model: capillary flow from the surface through the resolved,
                           # rigid pores only; not a wetting or disintegration time (see report.md)
surface_tension_n_m: 0.0700  # liquid properties; they set the model's time scale (default water at 37 °C)
viscosity_pa_s: 0.000692
contact_angle_deg: 0.0     # 0 = perfect wetting; times scale with 1 / cos(angle)
snow_sigma: 0.4            # SNOW: Gaussian smoothing of the distance map before peak search (voxels)
snow_r_max: 4              # SNOW: radius of the peak-search window (voxels)
network_parallel: false    # SNOW: PoreSpy's chunked multi-core mode, slightly different at chunk borders
html: true                 # interactive 3D network view (needs plotly)
html_plotlyjs: inline      # inline (works offline, ~4 MB) | cdn (small file, needs internet)

# --- outputs --------------------------------------------------------------------
figures: true              # QC figures (PNG)
export_masks: false        # write envelope / pore / open-pore masks as calibrated TIFF stacks
viewer_data: false         # write viewer/ for the results viewer of the tabpore app (10-30 MB)
seed: 0                    # random seed for sampling
"""


@dataclass
class Config:
    # input
    voxel_size_um: float | None = None
    crop: list | None = None
    bin_factor: int = 1
    # preprocessing
    denoise: str = "auto"
    median_size: int = 3
    gaussian_sigma: float = 0.5
    # segmentation
    threshold_method: str = "otsu"
    threshold_value: float | None = None
    multiotsu_classes: int = 3
    solid_phases: list | None = None
    ignore_value: float | None = None
    pores_are_bright: bool = False
    envelope_mode: str = "auto"
    closing_radius_um: float = 100.0
    closing_radius_vox: float | None = None
    min_pore_voxels: int = 8
    connectivity: int = 6
    # porosity
    shell_exclusion_um: float = 100.0
    shell_exclusion_vox: float | None = None
    compression_axis: str | int = "auto"
    profile_bins: int = 40
    sensitivity_steps: list = field(default_factory=lambda: [-0.1, -0.05, 0.0, 0.05, 0.1])
    psd: bool = True
    psd_sizes: int = 25
    # density
    tablet_mass_mg: float | None = None
    true_density_g_cm3: float | None = None
    # memory
    low_memory: str | bool = "auto"
    memory_limit_gb: float | None = None
    workdir: str | None = None
    keep_workdir: bool = False
    # network
    network: bool = True
    network_method: str = "streams"
    stream_prune: float = 1.0
    ingress: bool = True
    surface_tension_n_m: float = 0.0700
    viscosity_pa_s: float = 0.000692
    contact_angle_deg: float = 0.0
    snow_sigma: float = 0.4
    snow_r_max: int = 4
    network_parallel: bool = False
    html: bool = True
    html_plotlyjs: str = "inline"
    # outputs
    figures: bool = True
    export_masks: bool = False
    viewer_data: bool = False
    seed: int = 0

    def __post_init__(self):
        self.validate()

    def validate(self) -> None:
        def choice(name, options):
            v = getattr(self, name)
            if v not in options:
                raise ValueError(f"{name} must be one of {options}, got {v!r}")

        choice("denoise", ("auto", "median", "gaussian", "none"))
        choice("threshold_method", THRESHOLD_METHODS)
        choice("envelope_mode", ("auto", "full"))
        choice("connectivity", (6, 18, 26))
        choice("html_plotlyjs", ("inline", "cdn"))
        choice("network_method", ("streams", "snow"))
        if isinstance(self.low_memory, str):
            v = self.low_memory.lower()
            self.low_memory = {"true": True, "on": True, "yes": True, "false": False, "off": False,
                               "no": False}.get(v, v)
        choice("low_memory", ("auto", True, False))
        if self.memory_limit_gb is not None and self.memory_limit_gb <= 0:
            raise ValueError("memory_limit_gb must be positive")
        if not 0 <= self.contact_angle_deg < 90:
            raise ValueError("contact_angle_deg must be in [0, 90): above 90° there is no spontaneous uptake")
        if self.surface_tension_n_m <= 0 or self.viscosity_pa_s <= 0:
            raise ValueError("surface_tension_n_m and viscosity_pa_s must be positive")
        if self.compression_axis not in ("auto", 0, 1, 2):
            if isinstance(self.compression_axis, str) and self.compression_axis.isdigit():
                self.compression_axis = int(self.compression_axis)
            choice("compression_axis", ("auto", 0, 1, 2))
        if self.threshold_method == "manual" and self.threshold_value is None:
            raise ValueError("threshold_method 'manual' needs threshold_value")
        if self.voxel_size_um is not None and self.voxel_size_um <= 0:
            raise ValueError("voxel_size_um must be positive")
        if int(self.bin_factor) < 1:
            raise ValueError("bin_factor must be >= 1")
        if self.crop is not None and len(self.crop) != 6:
            raise ValueError("crop must be [z0, z1, y0, y1, x0, x1]")
        if (self.tablet_mass_mg is None) != (self.true_density_g_cm3 is None):
            raise ValueError("give both tablet_mass_mg and true_density_g_cm3, or neither")
        for name in ("closing_radius_vox", "closing_radius_um", "min_pore_voxels", "shell_exclusion_vox",
                     "shell_exclusion_um", "median_size"):
            v = getattr(self, name)
            if v is not None and v < 0:
                raise ValueError(f"{name} must be >= 0")

    # ------------------------------------------------------------------ lengths in voxels
    def closing_vox(self, voxel_size_um: float | None) -> float:
        """Envelope closing radius in voxels: closing_radius_vox if given, else closing_radius_um
        at this voxel size, else 5 voxels."""
        if self.closing_radius_vox is not None:
            return float(self.closing_radius_vox)
        return float(self.closing_radius_um) / voxel_size_um if voxel_size_um else 5.0

    def shell_vox(self, voxel_size_um: float | None) -> float:
        """Depth of the outer layer excluded from core porosity, in voxels (as closing_vox)."""
        if self.shell_exclusion_vox is not None:
            return float(self.shell_exclusion_vox)
        return float(self.shell_exclusion_um) / voxel_size_um if voxel_size_um else 5.0

    # ------------------------------------------------------------------ I/O
    @classmethod
    def from_dict(cls, d: dict | None) -> "Config":
        d = dict(d or {})
        valid = {f.name for f in fields(cls)}
        unknown = sorted(set(d) - valid)
        if unknown:
            raise ValueError(f"Unknown setting(s) {unknown}. Valid settings: {sorted(valid)}")
        return cls(**d)

    @classmethod
    def from_yaml(cls, path: str | Path) -> "Config":
        import yaml

        with open(path) as fh:
            return cls.from_dict(yaml.safe_load(fh) or {})

    def updated(self, **overrides) -> "Config":
        """Copy with the non-None overrides applied."""
        d = self.to_dict()
        d.update({k: v for k, v in overrides.items() if v is not None})
        return Config.from_dict(d)

    def to_dict(self) -> dict:
        return asdict(self)


def write_default_config(path: str | Path) -> Path:
    path = Path(path)
    path.write_text(DEFAULT_CONFIG_YAML)
    return path
