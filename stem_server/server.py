"""Local AI helper for Flipside: Demucs stem splitting and RAVE "AI instrument" models.

Listens on 127.0.0.1 only. The app posts raw audio and gets audio back.
Audio never leaves this computer. Models are downloaded once, on first use:
Demucs from its official source, RAVE models from IRCAM's public model API.

  GET  /health                       -> {"ok", "ready", "error", "rave": [model names]}
  GET  /progress                     -> {"p": 0..1, "task": str}
  POST /separate?sr=&model=          -> body: float32 planar stereo (all of L, then all of R)
                                        reply: float32 planar stems, names in the X-Stems header
  POST /timbre?sr=&model=&variation=&seed=
                                     -> body and reply: float32 planar stereo, same length
"""
import json
import re
import threading
import urllib.request
import warnings
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, urlparse

warnings.filterwarnings("ignore")

import torch  # noqa: E402

PORT = 8765
DEMUCS_MODELS = {"htdemucs", "htdemucs_6s"}
RAVE_API = "https://play.forum.ircam.fr/rave-vst-api"
MODEL_DIR = Path(__file__).parent / "models"
NAME_OK = re.compile(r"^[A-Za-z0-9_\-]{1,64}$")
# Pages allowed to use this server: the app running locally, and its hosted copy.
ORIGIN_OK = re.compile(r"^(https?://(localhost|127\.0\.0\.1|\[::1\])(:\d+)?|https://contact219\.github\.io)$")

state = {"error": "", "progress": 0.0, "task": ""}
demucs = {}
rave = {}
rave_catalog: list[str] = []
work_lock = threading.Lock()
load_lock = threading.Lock()


def get_demucs(name: str):
    with load_lock:
        if name not in demucs:
            from demucs.pretrained import get_model

            state["task"] = f"Loading the {name} model"
            m = get_model(name)
            m.eval()
            demucs[name] = m
            print(f"[ai] {name} ready", flush=True)
        return demucs[name]


def startup():
    try:
        get_demucs("htdemucs")
    except Exception as e:  # shown to the app through /health
        state["error"] = f"{type(e).__name__}: {e}"
        print(f"[ai] could not load Demucs: {state['error']}", flush=True)
    load_catalog()


def load_catalog():
    """Names of the RAVE models IRCAM publishes, plus any .ts files dropped into models/."""
    global rave_catalog
    MODEL_DIR.mkdir(exist_ok=True)
    cache = MODEL_DIR / "catalog.json"
    names: list[str] = []
    try:
        with urllib.request.urlopen(f"{RAVE_API}/get_available_models", timeout=20) as r:
            data = json.load(r)
        names = [k for k, v in data.items() if isinstance(v, dict) and NAME_OK.match(k) and "onnx" not in k.lower()]
        cache.write_text(json.dumps(names))
    except Exception:
        if cache.exists():
            names = json.loads(cache.read_text())
    local = [p.stem for p in MODEL_DIR.glob("*.ts") if NAME_OK.match(p.stem)]
    rave_catalog = sorted(set(names) | set(local), key=lambda n: (n not in local, n.lower()))
    print(f"[ai] {len(rave_catalog)} AI instrument models available", flush=True)


def separate(raw: bytes, sr: int, name: str) -> tuple[bytes, list[str]]:
    import julius
    from demucs.apply import apply_model

    model = get_demucs(name)
    x = torch.frombuffer(bytearray(raw), dtype=torch.float32)
    n = x.numel() // 2
    mix = x[: n * 2].reshape(2, n).clone()

    wav = mix if sr == model.samplerate else julius.resample_frac(mix, sr, model.samplerate)
    ref = wav.mean(0)
    mean, std = ref.mean(), ref.std() + 1e-8
    wav = (wav - mean) / std
    total = wav.shape[-1]

    def on_progress(info):
        try:
            off = info.get("segment_offset", 0)
            if info.get("state") == "end":
                state["progress"] = min(0.99, max(state["progress"], off / max(1, total)))
        except Exception:
            pass

    state["progress"] = 0.0
    state["task"] = "Splitting stems"
    with torch.no_grad():
        try:
            out = apply_model(model, wav[None], shifts=0, split=True, overlap=0.25,
                              progress=False, callback=on_progress)[0]
        except TypeError:  # older Demucs without the callback argument
            out = apply_model(model, wav[None], shifts=0, split=True, overlap=0.25, progress=False)[0]
    out = out * std + mean

    stems = {}
    for src, s in zip(model.sources, out):
        if sr != model.samplerate:
            s = julius.resample_frac(s, model.samplerate, sr)
        if s.shape[-1] < n:
            s = torch.nn.functional.pad(s, (0, n - s.shape[-1]))
        stems[src] = s[:, :n]
    # "other" is whatever the rest leave behind, so the stems always add up to the song
    order = [s for s in ["drums", "bass", "vocals", "guitar", "piano"] if s in stems]
    rest = mix.clone()
    for s in order:
        rest -= stems[s]
    stems["other"] = rest
    order.append("other")
    state["progress"] = 1.0
    state["task"] = ""
    return torch.cat([stems[k].reshape(-1) for k in order]).contiguous().numpy().tobytes(), order


def get_rave(name: str):
    with load_lock:
        if name in rave:
            return rave[name]
        if name not in rave_catalog:
            raise ValueError(f"Unknown AI instrument model: {name}")
        path = MODEL_DIR / f"{name}.ts"
        if not path.exists():
            tmp = path.with_suffix(".part")
            state["task"] = f"Downloading the {name} model (once only)"
            state["progress"] = 0.0
            with urllib.request.urlopen(f"{RAVE_API}/get_model/{name}", timeout=60) as r, open(tmp, "wb") as f:
                total = int(r.headers.get("Content-Length") or 0)
                done = 0
                while chunk := r.read(1 << 20):
                    f.write(chunk)
                    done += len(chunk)
                    if total:
                        state["progress"] = done / total
            tmp.replace(path)
        state["task"] = f"Loading the {name} model"
        m = torch.jit.load(str(path)).eval()
        sr = 44100
        for buf_name, buf in m.named_buffers():
            if buf_name.endswith("sampling_rate") and buf.numel() == 1:
                sr = int(buf.item())
                break
        while len(rave) >= 2:  # these are large: keep at most two in memory
            rave.pop(next(iter(rave)))
        rave[name] = (m, sr)
        print(f"[ai] AI instrument {name} ready ({sr} Hz)", flush=True)
        return rave[name]


def timbre(raw: bytes, sr: int, name: str, variation: float, seed: int) -> bytes:
    import julius

    model, msr = get_rave(name)
    x = torch.frombuffer(bytearray(raw), dtype=torch.float32)
    n = x.numel() // 2
    st = x[: n * 2].reshape(2, n)
    mono = st.mean(0)
    wav = mono if sr == msr else julius.resample_frac(mono, sr, msr)
    m = wav.shape[-1]
    block = 8192
    padded = torch.nn.functional.pad(wav, (0, (-m) % block))
    state["task"] = f"Playing it through {name}"
    state["progress"] = 0.5
    with torch.no_grad():
        z = model.encode(padded[None, None])
        if variation > 0:
            g = torch.Generator().manual_seed(seed)
            z = z + torch.randn(z.shape, generator=g) * variation * 1.5
        y = model.decode(z)[0]
    y = y[:2] if y.shape[0] >= 2 else y.repeat(2, 1)
    y = y[:, :m]
    if msr != sr:
        y = julius.resample_frac(y, msr, sr)
    if y.shape[-1] < n:
        y = torch.nn.functional.pad(y, (0, n - y.shape[-1]))
    y = y[:, :n]
    # match the loudness of what went in
    ref = st.pow(2).mean().sqrt()
    cur = y.pow(2).mean().sqrt()
    if cur > 1e-7:
        y = y * min(8.0, float(ref / cur))
    state["progress"] = 1.0
    state["task"] = ""
    return y.contiguous().reshape(-1).numpy().tobytes()


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, *args):
        pass

    def _cors(self):
        origin = self.headers.get("Origin", "")
        if ORIGIN_OK.match(origin):
            self.send_header("Access-Control-Allow-Origin", origin)
            self.send_header("Vary", "Origin")
            self.send_header("Access-Control-Allow-Headers", "Content-Type")
            self.send_header("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
            self.send_header("Access-Control-Expose-Headers", "X-Stems")
            # lets a hosted (https) page talk to this computer-local server
            self.send_header("Access-Control-Allow-Private-Network", "true")

    def _send(self, code: int, body: bytes, ctype: str, extra: dict | None = None):
        self.send_response(code)
        self._cors()
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(body)))
        for k, v in (extra or {}).items():
            self.send_header(k, v)
        self.end_headers()
        self.wfile.write(body)

    def _json(self, code: int, obj):
        self._send(code, json.dumps(obj).encode(), "application/json")

    def do_OPTIONS(self):
        self._send(204, b"", "text/plain")

    def do_GET(self):
        path = urlparse(self.path).path
        if path == "/health":
            self._json(200, {"ok": True, "ready": "htdemucs" in demucs, "error": state["error"], "rave": rave_catalog})
        elif path == "/progress":
            self._json(200, {"p": state["progress"], "task": state["task"]})
        else:
            self._json(404, {"error": "not found"})

    def do_POST(self):
        url = urlparse(self.path)
        if url.path not in ("/separate", "/timbre"):
            return self._json(404, {"error": "not found"})
        origin = self.headers.get("Origin", "")
        if origin and not ORIGIN_OK.match(origin):
            return self._json(403, {"error": "local use only"})
        q = parse_qs(url.query)
        arg = lambda k, d: q.get(k, [d])[0]  # noqa: E731
        try:
            sr = int(arg("sr", "44100"))
            raw = self.rfile.read(int(self.headers.get("Content-Length", "0")))
            if not work_lock.acquire(blocking=False):
                return self._json(409, {"error": "The AI helper is busy with another job. Try again when it finishes."})
            try:
                if url.path == "/separate":
                    name = arg("model", "htdemucs")
                    if name not in DEMUCS_MODELS:
                        return self._json(400, {"error": f"Unknown stem model: {name}"})
                    body, names = separate(raw, sr, name)
                    self._send(200, body, "application/octet-stream", {"X-Stems": ",".join(names)})
                else:
                    name = arg("model", "")
                    if not NAME_OK.match(name):
                        return self._json(400, {"error": "Bad model name"})
                    body = timbre(raw, sr, name, float(arg("variation", "0")), int(arg("seed", "0")))
                    self._send(200, body, "application/octet-stream")
            finally:
                state["task"] = ""
                work_lock.release()
        except Exception as e:
            self._json(500, {"error": f"{type(e).__name__}: {e}"})


if __name__ == "__main__":
    threading.Thread(target=startup, daemon=True).start()
    print(f"[ai] listening on http://127.0.0.1:{PORT}", flush=True)
    ThreadingHTTPServer(("127.0.0.1", PORT), Handler).serve_forever()
