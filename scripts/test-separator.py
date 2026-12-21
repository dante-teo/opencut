import io
import re
import hashlib
import importlib.metadata
import runpy
import sys
from types import SimpleNamespace as Namespace
from pathlib import Path
from math import sqrt
code = sys.stdin.read()
worker = compile(code, "worker", "exec")
export = runpy.run_path(sys.argv[1])
roles = sys.argv[2:]
assert export["MUSIC"] == roles

class Weights:
    def load_state_dict(self, weights, strict):
        assert strict
        self.weights = weights


class Factory(Weights):
    sources = roles[::-1]


stub = Namespace(nn=Namespace(Module=Weights), load=lambda *a, **kw: {"klass": Factory, "state": 42})
args = Namespace(source=None, factory=None, labels=None, order=None)
assert export["deformer"](stub, args).net.weights == 42

class Release:
    def __truediv__(self, name):
        return Path(sys.argv[1]) if name == "hyperparams.yaml" else name


config = {"num_spks": 2, "modules": {"encoder": Weights(), "masknet": Weights(), "decoder": Weights()}}
sys.modules["hyperpyyaml"] = Namespace(load_hyperpyyaml=lambda stream: config)
stub.load = lambda path, **kw: path
speaker = export["sepformer"](stub, Release())
assert [speaker.encoder.weights, speaker.masknet.weights, speaker.decoder.weights] == [
    "encoder.ckpt", "masknet.ckpt", "decoder.ckpt"
]

path = Path(sys.argv[1])
digest = hashlib.sha256(path.read_bytes()).hexdigest()
sys.argv = ["worker", "deformer-s", digest, "2.8.0", "2", "1", "8000", "probe", str(path), *roles]
importlib.metadata.version = lambda _: "2.8.0"
stub.set_num_threads = stub.set_num_interop_threads = stub.manual_seed = stub.use_deterministic_algorithms = lambda _: None
stub.cuda = Namespace(is_available=lambda: False)
stub.backends = Namespace(mps=stub.cuda)
sys.modules.update(torch=stub, numpy=Namespace(), torchaudio=Namespace())


def load(buffer, map_location, _extra_files):
    assert map_location == "cpu" and buffer.read() == path.read_bytes()
    _extra_files["opencut.txt"] = tag
    return Namespace(eval=lambda: None)


stub.jit = Namespace(load=load)
for tag in (b"", b"deformer-m", " ".join(["deformer-s", *roles]).encode()):
    try:
        namespace = {}
        exec(worker, namespace)
    except ValueError as error:
        assert tag in (b"", b"deformer-m") and "Incompatible separator export" in str(error)
    except SystemExit as exit:
        assert tag.startswith(b"deformer-s ") and exit.code == 0
    else:
        raise AssertionError("probe entered inference")


predict_waveforms = namespace["predict_waveforms"]

class Tensor(list):
    def to(self, device):
        assert device == "cpu"
        return self
    def cpu(self):
        return self
    def float(self):
        return self
    def norm(self):
        return sqrt(sum(x*x for x in self))
    def __mul__(self, gain):
        return Tensor(x*gain for x in self)
    def flip(self, dim):
        assert dim == 0
        return Tensor(reversed(self))
    def __getitem__(self, key):
        if key is None:
            return Tensor([self])
        value = super().__getitem__(key)
        return Tensor(value) if isinstance(key, slice) else value
    def mean(self, dim, keepdim):
        assert dim == 0 and keepdim
        return Tensor([Tensor((x+y)/2 for x,y in zip(*self))])
    @property
    def shape(self):
        return (len(self),) + getattr(self[0], "shape", ())
    @property
    def T(self):
        return Tensor(map(Tensor,zip(*self)))

class Torch:
    def dot(x,y):
        return sum(a*b for a,b in zip(x,y))
    def stack(pairs, dim):
        if dim == 0:
            return Tensor(pairs)
        assert dim == 1
        return list(zip(*pairs))
    def cat(rows,dim):
        assert dim == 0
        return [row[0] for row in rows]

a,b,z = Tensor([1,-1,1,-1]),Tensor([1,1,-1,-1]),Tensor([0]*4)
mix = Tensor([a,b])
for swapped in (False,True):
    def model(signal):
        if signal[0] == a:
            pair = [a,z]
        elif signal[0] == b:
            pair = [b,z] if swapped else [z,b]
        else:
            assert signal == mix.mean(0,True)
            pair = [a,b]
        return Tensor([Tensor([pair[0] * -8., pair[1] * 16.]).T])
    assert predict_waveforms(model,mix,2,True,[], "cpu",Torch) == [(a,z),(z,b)]

class Sources:
    ndim,shape = 4,(1,len(roles),2,4)
    def __getitem__(self,key):
        return Tensor([Tensor([Tensor([key[1]]*4),z])])
def instruments(signal):
    assert signal.shape == (1,2,4)
    return export["music_outputs"](Sources(),roles[::-1])
outputs = predict_waveforms(instruments,mix,2,False,roles,"cpu",Torch)
assert [row[0][0] for row in outputs] == list(reversed(range(len(roles))))
try:
    predict_waveforms(lambda _: {},mix,2,False,roles,"cpu",Torch)
except ValueError:
    pass
else:
    raise AssertionError("missing labels accepted")


def check_native_discovery():
    checkpoint, pin = path, digest
    probe, count = re.subn(r"('deformer-m': ?')[a-f0-9]{64}'", r"\g<1>" + pin + "'", code)
    assert count == 1
    runtime = Namespace(__version__="1.0.0")
    sys.modules["deformer"] = runtime
    args = ["worker", "deformer-m", pin, "1.0.0", "2", "1", "44100", "probe", str(checkpoint), *roles]
    original_args, original_output = sys.argv, sys.__stdout__
    def load_forbidden(*args, **kwargs):
        raise AssertionError("native model was materialized for discovery")
    original_load = stub.load
    try:
        sys.argv = args
        stub.load = load_forbidden
        sys.__stdout__ = io.StringIO()
        try:
            exec(probe, {})
        except SystemExit as status:
            assert status.code == 0 and sys.__stdout__.getvalue().strip() == "cpu"
        else:
            raise AssertionError("missing probe exit")
        runtime.__version__ = "0"
        try:
            exec(probe, {})
        except ValueError as err:
            assert "Incompatible DeFormer runtime" in str(err)
        else:
            raise AssertionError("wrong version accepted")
        runtime.__version__ = "1.0.0"
        args[8] = str(Path(__file__).resolve())
        try:
            exec(probe, {})
        except ValueError as err:
            assert "digest mismatch" in str(err)
        else:
            raise AssertionError("corrupt checkpoint accepted")
    finally:
        stub.load = original_load
        sys.argv, sys.__stdout__ = original_args, original_output
        del sys.modules["deformer"]


check_native_discovery()
