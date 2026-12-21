export const stemModels = {
  'bandit-v2': {
    domain: 'speech',
    version: '0.0.3',
    modelId: 'zenodo:12701995/multi',
    sha256: 'abcfccf65446752a057f4a302c941479a54b7560ebf8d7bca039d2ea98e64cfc',
  },
  htdemucs: {
    domain: 'singing',
    version: '4.0.1',
    modelId: '955717e8',
    sha256: '8726e21a993978c7ba086d3872e7608d7d5bfca646ca4aca459ffda844faa8b4',
  },
} as const;
export type StemBackend = keyof typeof stemModels;

export const workerRates = [
  8000, 12000, 16000, 22050, 24000, 32000, 44100, 48000, 88200, 96000,
];

const waveformAdapter = String.raw`
def bound_deformer(net):
    from deformer.model.layers import ResidualAttention, ResidualMLP
    import torch
    def split(f,axis,limit):
        def apply(*args):
            if args[0].size(axis) <=limit: return f(*args)
            out=None
            for i in range(0,args[0].size(axis),limit):
                a = [x.narrow(axis,i,min(limit,x.size(axis)-i)) for x in args]
                z = f(*a)
                if out is None:
                    dims=list(z.shape)
                    dims[axis]=args[0].size(axis)
                    out=z.new_empty(dims)
                out.narrow(axis,i,z.size(axis)).copy_(z)
                del z
            return out
        return apply
    for layer in net.modules():
        if isinstance(layer,ResidualAttention):
            layer.forward=split(layer.forward,0,6)
        elif isinstance(layer,ResidualMLP):
            flat=split(layer.forward,0,12288)
            layer.forward=lambda x,flat=flat:flat(x.reshape(-1,x.shape[-1])).reshape(x.shape)
    def decode(x,levels,rows_per_item,summed_readout=False):
        out=[]
        if summed_readout or rows_per_item != net.n_slots or len(x) != net.n_slots:
            raise ValueError('Expected one full DeFormer window')
        for k,slot in enumerate(x.split(1,dim=0)):
            for i,(fusion, up, (skip,sizes,pre)) in enumerate(zip(net.fusions,net.upsamplers,reversed(levels))):
                slot=fusion(slot,skip)
                slot=(up.slots[k] if hasattr(up,'slots') else up)(slot,sizes,pre)
            out.append(slot)
        return torch.cat(out)
    net._decode=decode

def predict_waveforms(model, mix, channels, speakers, roles, device, torch):
    n = mix.shape[1]
    if speakers:
        def separate(signal):
            prediction = model(signal.to(device)).cpu().float()
            if prediction.shape != (1,n,2):
                raise ValueError('Invalid SepFormer output')
            estimates = prediction[0].T
            # SI-SNR training leaves the gain and polarity of each output
            # unspecified. Solve the two-column projection of the actual
            # mixture, avoiding amplification of a near-singular difference.
            a, b = estimates
            aa, ab, bb = (float(torch.dot(x, y)) for x, y in [(a,a),(a,b),(b,b)])
            am, bm = (float(torch.dot(x, signal[0])) for x in (a,b))
            det = aa * bb - ab * ab
            if det > 1e-5 * aa * bb:
                ga, gb = (bb * am - ab * bm) / det, (aa * bm - ab * am) / det
            else:
                # Rank one, including a single active speaker or silence.
                total = aa + bb
                ga, gb = (am / total, bm / total) if total > 0 else (0., 0.)
            return torch.stack([a * ga, b * gb], dim=0)
        if channels == 1:
            return separate(mix[:1]).unsqueeze(1)
        reference = separate(mix.mean(0, keepdim=True))
        def align(signal):
            pair = separate(signal)
            def similarity(a,b):
                return torch.dot(a,b) / (a.norm()*b.norm() + 1e-12)
            direct = similarity(pair[0],reference[0]) + similarity(pair[1],reference[1])
            swapped = similarity(pair[1],reference[0]) + similarity(pair[0],reference[1])
            return pair.flip(0) if swapped > direct else pair
        return torch.stack([align(mix[:1]), align(mix[1:])], dim=1)
    prediction = model(mix[None].to(device))
    if hasattr(model, 'cfg') and hasattr(model.cfg, 'sources'):
        names = {'ac_guitar':'acoustic-guitar','e_guitar':'electric-guitar',
                 'wind':'winds','pitched_perc':'pitched-percussion','sfx':'effects'}
        prediction = {names.get(label, label): prediction[:,k]
                      for k,label in enumerate(model.cfg.sources)}
    if set(prediction) != set(roles) or any(prediction[r].shape != (1,2,n) for r in roles):
        raise ValueError('Invalid instrument labels')
    estimates = torch.cat([prediction[r].cpu().float() for r in roles], dim=0)
    return estimates.mean(1, keepdim=True) if channels == 1 else estimates
`;

export const stemWorker = String.raw`
${waveformAdapter}
import sys, os, resource, hashlib, io, pathlib, importlib.metadata as metadata, contextlib, stat
resource.setrlimit(resource.RLIMIT_FSIZE, (0, 0))
resource.setrlimit(resource.RLIMIT_CORE, (0, 0))
backend, digest, version, channels, frames, rate, device, checkpoint, *roles = sys.argv[1:]
channels, frames, rate = int(channels), int(frames), int(rate)
if channels not in (1,2) or rate not in (${workerRates.join(',')}) or not 0 < frames <= 600 * rate:
    raise ValueError('Invalid source dimensions')
for key in ('OPENBLAS_NUM_THREADS','OMP_NUM_THREADS','MKL_NUM_THREADS','NUMEXPR_NUM_THREADS','VECLIB_MAXIMUM_THREADS','BLIS_NUM_THREADS'):
    os.environ[key] = '1'
if device not in ('cuda','probe'):
    os.environ['CUDA_VISIBLE_DEVICES'] = ''
os.environ['CUBLAS_WORKSPACE_CONFIG'] = ':4096:8'
os.environ['NUMBA_DISABLE_JIT'] = '1'
os.environ['TORCH_DISABLE_ADDR2LINE'] = '1'
bandit = backend == 'bandit-v2'
speakers = backend == 'sepformer-wsj02mix'
native_weights = {
    'deformer-s':'b29e871046261030f0d8a589d7d5f6db57b5779897cd9c0c4ede0c9f18dd2718',
    'deformer-m':'71e7349625f591af13ecfb2a6dee3411f80609be7066bb278826ef0952d6f7ae',
}
is_deformer = backend in native_weights and native_weights[backend] == digest
exported = backend not in ('htdemucs','bandit-v2')
if not exported and metadata.version('eluate' if bandit else 'demucs') != version:
    raise RuntimeError('Incompatible separator')
for package in ('torch','torchaudio'):
    if metadata.version(package).split('+')[0] != '2.8.0':
        raise RuntimeError('Incompatible ' + package)
path = pathlib.Path(checkpoint)
if not path.is_absolute():
    raise ValueError('Expected absolute model path')
with os.fdopen(os.open(path, os.O_RDONLY | os.O_NONBLOCK | os.O_NOFOLLOW), 'rb') as source:
    info = os.fstat(source.fileno())
    if not stat.S_ISREG(info.st_mode) or not 0 < info.st_size <= 1073741824:
        raise ValueError('Invalid model file')
    if device == 'probe' and is_deformer:
        checksum = hashlib.sha256()
        remaining = info.st_size
        while remaining:
            chunk = source.read(min(remaining, 1024 * 1024))
            if not chunk:
                raise ValueError('Truncated checkpoint')
            remaining -= len(chunk)
            checksum.update(chunk)
        if source.read(1) or checksum.hexdigest() != digest:
            raise ValueError('Checkpoint digest mismatch')
    else:
        payload = source.read(info.st_size)
        if len(payload) != info.st_size or source.read(1) or hashlib.sha256(payload).hexdigest() != digest:
            raise ValueError('Checkpoint digest mismatch')
with contextlib.redirect_stdout(sys.stderr):
    import numpy as np, torch, torchaudio
    torch.set_num_threads(1)
    torch.set_num_interop_threads(1)
    torch.manual_seed(0)
    torch.use_deterministic_algorithms(True)
    if is_deformer:
        import deformer
        if deformer.__version__ != '1.0.0':
            raise ValueError('Incompatible DeFormer runtime')
        if device == 'probe':
            print('cpu', file=sys.__stdout__)
            sys.exit(0)
        data = torch.load(io.BytesIO(payload), map_location='cpu', weights_only=True)
        del payload
        if data['format_version'] != 1:
            raise ValueError('Invalid DeFormer release')
        cfg = deformer.DeFormerConfig(**data['config'])
        if (cfg.sample_rate, cfg.segment_samples, cfg.audio_channels) != (44100,176400,2) or tuple(cfg.sources) != tuple(deformer.SLOT_NAMES):
            raise ValueError('Invalid DeFormer layout')
        model = deformer.DeFormer(cfg)
        model.load_state_dict(data['model'], strict=True)
        del data
        if device != 'cpu':
            raise ValueError('Unsupported DeFormer device')
        torch.set_num_threads(4)
        bound_deformer(model)
        model.eval()
        native = cfg.sample_rate
    elif exported:
        extra = {'opencut.txt': b''}
        model = torch.jit.load(io.BytesIO(payload), map_location='cpu', _extra_files=extra).eval()
        if extra['opencut.txt'] != ' '.join([backend, *roles]).encode():
            raise ValueError('Incompatible separator export')
        if device == 'probe':
            print('cpu', 'mps' if torch.backends.mps.is_available() else '', 'cuda' if torch.cuda.is_available() else '', file=sys.__stdout__)
            sys.exit(0)
        model.to(device)
        if device != 'cpu':
            # Legacy CPU traces may hard-code allocation on the tracing device.
            for module in model.modules():
                for method in module._c._method_names():
                    for op in module._c._get_method(method).graph.nodes():
                        if op.kind()=='prim::Constant' and op.output().type().kind()=='DeviceObjType' and op.s('value')=='cpu':
                            op.s_('value',device)
        del payload
        native = 8000 if speakers else 44100
    else:
        if bandit:
            from eluate.core.separator import BanditSeparator
            from eluate.utils.paths import get_model_paths
            from eluate._vendor.mss_training.utils.settings import get_model_from_config
            separator = BanditSeparator(device=torch.device('cpu'), checkpoint_path=path)
            _, config_path = get_model_paths()
            model, config = get_model_from_config('bandit_v2', str(config_path))
            if int(config.audio.sample_rate) != 48000 or 'speech' not in config.training.instruments:
                raise ValueError('Incompatible Bandit configuration')
        else:
            from demucs.states import load_model
            from demucs.apply import apply_model
        # Both pinned releases serialize Python objects. Never reopen the verified pathname.
        package = torch.load(io.BytesIO(payload), map_location='cpu', weights_only=False)
        del payload
        if bandit:
            state = package.get('state_dict', package.get('model_state_dict', package))
            if any(k.startswith('model.') for k in state):
                state = {k[6:]:v for k,v in state.items() if k.startswith('model.')}
            model.load_state_dict(state, strict=True)
            del state
            separator._model, separator._config = model.float().cpu().eval(), config
            separator.model_sample_rate = native = 48000
        else:
            model = load_model(package).float().cpu().eval()
            native = int(model.samplerate)
            if native != 44100 or model.audio_channels != 2 or 'vocals' not in model.sources:
                raise ValueError('Incompatible HTDemucs configuration')
        del package
    def infer():
        raw = bytearray(frames * channels * 4)
        size = sys.stdin.buffer.readinto(raw)
        if size == 0:
            return False
        if size != len(raw):
            raise ValueError('Incomplete input')
        mix = torch.from_numpy(np.frombuffer(raw, dtype='<f4').reshape(frames, channels).T.copy())
        del raw
        if not torch.isfinite(mix).all():
            raise ValueError('Nonfinite input')
        if channels == 1:
            mix = mix.expand(2, -1).contiguous()
        with torch.inference_mode():
            if rate != native:
                mix = torchaudio.functional.resample(mix, rate, native)
            n = mix.shape[1]
            if exported:
                padded = torch.nn.functional.pad(mix, (0, (4 if is_deformer else 6) * native - n))
                estimates = predict_waveforms(model, padded, channels, speakers, roles, device, torch)[:,:,:n]
                if rate != native:
                    estimates = torchaudio.functional.resample(estimates, native, rate)
                if estimates.shape[-1] < frames or not torch.isfinite(estimates).all():
                    raise ValueError('Invalid model estimates')
                if not torch.count_nonzero(mix):
                    estimates.zero_()
                output = estimates[:,:,:frames].transpose(1,2).contiguous().numpy().astype('<f4',copy=False)
                sys.__stdout__.buffer.write(memoryview(output).cast('B'))
                return True
            if bandit:
                class Sink:
                    def __init__(self, keep):
                        self.data = np.empty((n, 2), dtype=np.float32) if keep else None
                        self.offset = 0
                    def write(self, block):
                        if self.data is None:
                            return
                        end = self.offset + len(block)
                        if end > n or block.shape != (len(block), 2):
                            raise ValueError('Invalid Bandit block')
                        self.data[self.offset:end] = block
                        self.offset = end
                writers = {name:Sink(name == 'speech') for name in config.training.instruments}
                separator._demix_streaming(mix.numpy(), writers, None)
                speech = writers['speech']
                if speech.offset != n:
                    raise ValueError('Incomplete Bandit result')
                voice = torch.from_numpy(speech.data.T.copy())
            else:
                reference = mix.mean(0)
                center = reference.mean()
                scale = reference.std(unbiased=False)
                if scale < 1e-7:
                    scale = mix.std(unbiased=False).clamp_min(1e-7)
                prediction = apply_model(model, ((mix-center)/scale)[None], shifts=0, split=True, overlap=0.25, progress=False, num_workers=0, device='cpu')
                voice = prediction[0, model.sources.index('vocals')] * scale + center / len(model.sources)
                del prediction
            if voice.shape != (2,n) or not torch.isfinite(voice).all():
                raise ValueError('Invalid inference result')
            if channels == 1:
                voice = voice.mean(0, keepdim=True)
            if rate != native:
                voice = torchaudio.functional.resample(voice, native, rate)
            if voice.shape[1] < frames or not torch.isfinite(voice).all():
                raise ValueError('Invalid resampled result')
            # A model bias on exact digital silence must not create cancelling phantom stems.
            if not torch.count_nonzero(mix):
                voice.zero_()
            output = voice[:, :frames].T.contiguous().numpy().astype('<f4', copy=False)
        sys.__stdout__.buffer.write(memoryview(output).cast('B'))
        return True
    while infer():
        sys.__stdout__.buffer.flush()
`;
