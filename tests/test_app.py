"""The app: its server (security, uploads, runs), the worker's progress and the viewer data."""

import io
import json
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
import zipfile
from pathlib import Path

import numpy as np
import pytest

from tabpore import Config
from tabpore.app.scan import inspect_scan, resolve_upload
from tabpore.app.server import add_results_folder, make_server
from tabpore.app.worker import Status, StepHandler
from tabpore.io import save_tiff_stack
from tabpore.pipeline import run
from tabpore.synthetic import make_tablet_phantom


@pytest.fixture(scope="module")
def scan(tmp_path_factory):
    ph = make_tablet_phantom("tiny", porosity=0.12, seed=4)
    return save_tiff_stack(tmp_path_factory.mktemp("scan") / "tablet.tif", ph.volume, ph.voxel_size_um)


class Client:
    def __init__(self, srv):
        self.base = f"http://127.0.0.1:{srv.server_address[1]}"
        self.opener = urllib.request.build_opener(urllib.request.HTTPCookieProcessor())

    def __call__(self, method, path, body=None, ctype="application/json", headers=None):
        data = body if isinstance(body, (bytes, type(None))) else json.dumps(body).encode()
        h = dict(headers or {})
        if data is not None:
            h["Content-Type"] = ctype
        req = urllib.request.Request(self.base + path, data=data, method=method, headers=h)
        try:
            with self.opener.open(req, timeout=120) as r:
                raw = r.read()
                return r.status, (json.loads(raw) if raw[:1] in (b"{", b"[") else raw)
        except urllib.error.HTTPError as e:
            return e.code, e.read()


@pytest.fixture
def app(tmp_path):
    srv = make_server(tmp_path / "ws", port=8851)
    t = threading.Thread(target=srv.serve_forever, kwargs={"poll_interval": 0.1}, daemon=True)
    t.start()
    c = Client(srv)
    yield srv, c
    srv.jobs.shutdown()
    srv.shutdown()
    srv.server_close()


def login(srv, c):
    st, _ = c("GET", f"/?key={srv.ws.token}")
    assert st == 200


def wait_done(c, rid, timeout=300):
    t0 = time.time()
    while time.time() - t0 < timeout:
        st, r = c("GET", f"/api/runs/{rid}")
        if r["state"] not in ("queued", "running") and not r["active"]:
            return r
        time.sleep(0.3)
    raise TimeoutError(rid)


def test_security(app):
    srv, c = app
    assert c("GET", "/api/info")[0] == 403                      # no session cookie
    assert c("GET", "/?key=wrong")[0] == 403
    login(srv, c)
    assert c("GET", "/api/info")[0] == 200
    port = srv.server_address[1]
    assert c("GET", "/api/info", headers={"Host": f"attacker.example:{port}"})[0] == 421   # DNS rebinding
    for nxt, where in (("/view?run=x", "/view"), ("//attacker.example/", "/"), ("https://attacker.example/", "/")):
        req = urllib.request.Request(f"{c.base}/?key={srv.ws.token}&next={urllib.parse.quote(nxt)}")
        with c.opener.open(req) as r:                                    # only same-app redirects
            assert urllib.parse.urlsplit(r.geturl()).netloc == f"127.0.0.1:{port}"
            assert urllib.parse.urlsplit(r.geturl()).path == where
    st, _ = c("POST", "/api/uploads", {}, headers={"Origin": "https://attacker.example"})
    assert st == 403                                             # cross-site request
    (srv.ws.runs / "r1").mkdir()
    for bad in ("/runs/r1/../../.session-key", "/runs/r1/%2e%2e/%2e%2e/.session-key", "/static/../server.py"):
        assert c("GET", bad)[0] == 404
    assert c("PUT", "/api/uploads/x?path=../../evil.txt", b"x", "application/octet-stream")[0] in (400, 404)
    assert c("POST", "/api/runs", "not json", "text/plain")[0] == 415
    st, notes = c("GET", "/api/ingress-notes")                  # what the water model assumes and leaves out
    assert st == 200 and notes["sections"][0]["title"] == "Pores the scan cannot see" and len(notes["references"]) >= 10


def test_upload_inspect_run_download_delete(app, scan):
    srv, c = app
    login(srv, c)
    st, up = c("POST", "/api/uploads", {})
    assert st == 200
    st, r = c("PUT", f"/api/uploads/{up['id']}?path=tablet.tif", Path(scan).read_bytes(), "application/octet-stream")
    assert st == 200 and r["bytes"] == Path(scan).stat().st_size
    st, info = c("POST", "/api/inspect", {"upload": up["id"]})
    assert st == 200, info
    Z = info["shape_zyx"][0]
    assert info["voxel_size_source"] == "ImageJ TIFF metadata" and info["voxel_size_um"] > 0
    assert len(info["display_range"]) == 2 and info["display_range"][1] > info["display_range"][0]
    for u in info["previews"].values():
        st, png = c("GET", u)
        assert st == 200 and png[:4] == b"\x89PNG"
    st, sl = c("POST", "/api/slice", {"upload": up["id"], "z": Z // 2, "display_range": info["display_range"]})
    assert st == 200 and sl["z"] == Z // 2 and sl["w"] > 0 and sl["h"] > 0 and sl["grey_b64"] and sl["mask_b64"]
    # no voxel size: refused before anything runs
    assert c("POST", "/api/runs", {"input": {"upload": up["id"]}, "settings": {}})[0] == 400
    assert c("POST", "/api/runs", {"input": {"upload": up["id"]}, "settings": {"voxel_size_um": 4, "nonsense": 1}})[0] == 400
    settings = {"voxel_size_um": info["voxel_size_um"], "crop": [1, Z - 1, None, None, None, None]}
    st, r = c("POST", "/api/runs", {"input": {"upload": up["id"]}, "sample": "tiny one", "settings": settings})
    assert st == 201
    rid = r["id"]
    done = wait_done(c, rid)
    assert done["state"] == "done", done.get("error")
    names = [s["name"] for s in done["status"]["steps"]]
    assert names[-1] == "Preparing the viewer" and all(s["end"] for s in done["status"]["steps"])
    assert done["result"]["total_percent"] > 0 and done["viewer"]
    summary = c("GET", f"/runs/{rid}/summary.json")[1]
    assert summary["input"]["crop"][:2] == [1, Z - 1]
    st, meta = c("GET", f"/runs/{rid}/viewer/meta.json")
    assert st == 200 and meta["labels_atlas"]["files"] and meta["net"] is not None
    for f in meta["labels_atlas"]["files"] + ["channels.b64.txt", "envelope_mesh.json"]:
        assert c("GET", f"/runs/{rid}/viewer/{f}")[0] == 200
    st, z = c("GET", f"/api/runs/{rid}/zip")
    names = zipfile.ZipFile(io.BytesIO(z)).namelist()
    assert st == 200 and any(n.endswith("summary.json") for n in names)
    assert not any("/viewer/" in n or n.endswith("status.json") for n in names)
    st, lst = c("GET", "/api/runs")
    assert [x["id"] for x in lst["runs"]] == [rid]
    assert c("POST", f"/api/runs/{rid}/delete", {})[0] == 200
    assert not (srv.ws.runs / rid).exists() and not (srv.ws.uploads / up["id"]).exists()


def test_local_path_cancel_and_queue(app, scan):
    srv, c = app
    login(srv, c)
    body = {"input": {"path": str(scan)}, "sample": "a", "settings": {"voxel_size_um": 4.0}}
    r1 = c("POST", "/api/runs", body)[1]["id"]
    r2 = c("POST", "/api/runs", {**body, "sample": "b"})[1]["id"]
    assert c("GET", f"/api/runs/{r2}")[1]["state"] == "queued"
    assert c("POST", f"/api/runs/{r2}/cancel", {})[1]["cancelled"]          # cancelled while waiting
    assert c("GET", f"/api/runs/{r2}")[1]["state"] == "cancelled"
    t0 = time.time()
    while c("GET", f"/api/runs/{r1}")[1]["state"] == "queued" and time.time() - t0 < 30:
        time.sleep(0.1)
    assert c("POST", f"/api/runs/{r1}/cancel", {})[1]["cancelled"]          # stopped while running
    r = wait_done(c, r1, 60)
    assert r["state"] == "cancelled"
    assert not (srv.ws.runs / r1 / "_work").exists()
    assert Path(scan).is_file()                                              # the scan itself is never touched


def test_browse_and_resolve(app, tmp_path, scan):
    srv, c = app
    login(srv, c)
    sl = tmp_path / "slices"
    sl.mkdir()
    for i in range(3):
        save_tiff_stack(sl / f"s_{i:03d}.tif", np.zeros((1, 8, 8), np.uint8))
    (sl / "scan.log").write_text("Pixel Size (um)=5.0\n")
    st, d = c("GET", f"/api/browse?path={sl}")
    assert st == 200 and d["n_images"] == 3
    st, d = c("GET", f"/api/browse?path={Path(scan).parent}")
    assert [e["kind"] for e in d["entries"] if e["name"] == "tablet.tif"] == ["volume"]   # a lone TIFF is a stack
    assert resolve_upload(tmp_path) == sl                                    # the folder with the slices
    mhd = tmp_path / "vol"
    mhd.mkdir()
    (mhd / "v.raw").write_bytes(b"\0" * 8)
    (mhd / "v.mhd").write_text("NDims = 3\nDimSize = 2 2 2\nElementType = MET_UCHAR\nElementDataFile = v.raw\n")
    assert resolve_upload(mhd).name == "v.mhd"
    with pytest.raises(ValueError):
        resolve_upload(_empty(tmp_path))


def _empty(tmp_path):
    d = tmp_path / "empty"
    d.mkdir()
    return d


def test_inspect_scan(scan):
    info, previews = inspect_scan(Path(scan))
    assert info["shape_zyx"][0] > 10 and set(previews) == {"xy", "xz", "yz"}
    assert info["memory"]["in_memory_gb"] > 0 and info["estimate_minutes"] > 0


def test_step_progress(tmp_path):
    import logging

    st = Status(tmp_path)
    h = StepHandler(st)
    lg = logging.getLogger("tabpore.test_steps")
    lg.addHandler(h)
    lg.setLevel(logging.INFO)
    lg.info("%s ...", "1/6 Denoising")
    lg.info("%s done (%.1f s)", "1/6 Denoising", 0.1)
    lg.info("%s ...", "2/6 Thresholding")
    lg.warning("something odd")
    lg.removeHandler(h)
    data = json.loads((tmp_path / "status.json").read_text())
    assert [s["name"] for s in data["steps"]] == ["1/6 Denoising", "2/6 Thresholding"]
    assert data["steps"][0]["end"] and data["steps"][1]["end"] is None
    assert data["warnings"] == ["something odd"]


def test_viewer_data_same_in_both_memory_modes(tmp_path, scan):
    outs = {}
    for mode in (False, True):
        out = tmp_path / str(mode)
        run(scan, out, Config(viewer_data=True, low_memory=mode, figures=False, html=False), sample="t")
        outs[mode] = out / "viewer"
    a, b = (json.loads((outs[m] / "meta.json").read_text()) for m in (False, True))
    for k in ("labels_atlas", "crop_origin_zyx", "slice_open_pct", "slice_closed_pct", "profiles", "psd", "uptake"):
        assert a[k] == b[k], k
    for f in a["labels_atlas"]["files"] + ["channels.b64.txt", "envelope_mesh.json"]:
        assert (outs[False] / f).read_bytes() == (outs[True] / f).read_bytes(), f
    # the label tiles hold the label volume exactly
    from PIL import Image

    tile = np.asarray(Image.open(outs[True] / a["labels_atlas"]["files"][0]))
    assert set(np.unique(tile)) <= {0, 85, 170, 255}


def test_open_results_folder(app, tmp_path, scan):
    srv, c = app
    login(srv, c)
    out = tmp_path / "cli_run"
    run(scan, out, Config(viewer_data=True, figures=False, html=False), sample="from the CLI")
    rid = add_results_folder(srv.ws, out)
    assert add_results_folder(srv.ws, out) == rid                          # added once
    st, r = c("GET", f"/api/runs/{rid}")
    assert r["state"] == "done" and r["viewer"] and r["external"] and r["sample"] == "from the CLI"
    assert c("GET", f"/runs/{rid}/viewer/meta.json")[0] == 200
    assert c("POST", f"/api/runs/{rid}/delete", {})[0] == 200
    assert (out / "summary.json").is_file()                                 # the folder itself stays


def test_solid_phases_in_both_memory_modes(tmp_path, scan):
    phases = [
        {"id": "powder_low", "label": "Low-density powder", "short_label": "Low-ρ powder", "hex": "#0284C7", "min": None, "max": 36000},
        {"id": "powder_med", "label": "Medium-density powder", "short_label": "Med-ρ powder", "hex": "#059669", "min": 36000, "max": 45000},
        {"id": "powder_high", "label": "High-density powder", "short_label": "High-ρ powder", "hex": "#7C3AED", "min": 45000, "max": None},
    ]
    outs = {}
    for mode in (False, True):
        out = tmp_path / f"mp_{mode}"
        cfg = Config(threshold_method="manual", threshold_value=22000, solid_phases=phases,
                     viewer_data=True, low_memory=mode, figures=False, html=False, psd=False, network=False)
        run(scan, out, cfg, sample="multi")
        outs[mode] = out
    sa = json.loads((outs[False] / "summary.json").read_text())
    sb = json.loads((outs[True] / "summary.json").read_text())
    assert sa["solid_phases"] == sb["solid_phases"]
    sp = sa["solid_phases"]["phases"]
    assert [p["id"] for p in sp] == ["powder_low", "powder_med", "powder_high"]
    assert abs(sum(p["solid_percent"] for p in sp) - 100.0) < 1e-6
    assert abs(sum(p["tablet_percent"] for p in sp) + sa["porosity"]["total_percent"] - 100.0) < 1e-4
    assert (outs[False] / "phases.csv").is_file()
    meta = json.loads((outs[False] / "viewer" / "meta.json").read_text())
    assert meta["label_scale"] == 36 and len(meta["solid_phases"]["phases"]) == 3
    from PIL import Image

    tile = np.asarray(Image.open(outs[False] / "viewer" / meta["labels_atlas"]["files"][0]))
    vals = set(np.unique(tile))
    assert any(v >= 144 for v in vals), f"expected multi-phase solid codes >= 144, got {vals}"

