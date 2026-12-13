// The supervisor owns all media I/O. The worker receives and returns only interleaved float PCM.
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

export const stemWorker = String.raw`
import sys, os, resource, hashlib, io, pathlib, importlib.metadata as metadata, contextlib, stat
resource.setrlimit(resource.RLIMIT_FSIZE, (0, 0))
resource.setrlimit(resource.RLIMIT_CORE, (0, 0))
backend, digest, version, channels, frames, rate = sys.argv[1:]
channels, frames, rate = int(channels), int(frames), int(rate)
if channels not in (1,2) or rate not in (8000,12000,16000,22050,24000,32000,44100,48000,88200,96000) or not 0 < frames <= 600 * rate:
    raise ValueError('Invalid source dimensions')
for key in ('OPENBLAS_NUM_THREADS','OMP_NUM_THREADS','MKL_NUM_THREADS','NUMEXPR_NUM_THREADS','VECLIB_MAXIMUM_THREADS','BLIS_NUM_THREADS'):
    os.environ[key] = '1'
os.environ['CUDA_VISIBLE_DEVICES'] = ''
os.environ['NUMBA_DISABLE_JIT'] = '1'
os.environ['TORCH_DISABLE_ADDR2LINE'] = '1'
bandit = backend == 'bandit-v2'
if backend not in ('bandit-v2','htdemucs') or metadata.version('eluate' if bandit else 'demucs') != version:
    raise RuntimeError('Incompatible separator')
for package in ('torch','torchaudio'):
    if metadata.version(package).split('+')[0] != '2.8.0':
        raise RuntimeError('Incompatible ' + package)
path = pathlib.Path.home()/'.eluate/models/checkpoint-multi.ckpt' if bandit else pathlib.Path(os.environ['TORCH_HOME'])/'hub/checkpoints/955717e8-8726e21a.th'
if not path.is_absolute():
    raise ValueError('Expected absolute model path')
with os.fdopen(os.open(path, os.O_RDONLY | os.O_NONBLOCK | os.O_NOFOLLOW), 'rb') as source:
    info = os.fstat(source.fileno())
    if not stat.S_ISREG(info.st_mode) or not 0 < info.st_size <= 1073741824:
        raise ValueError('Invalid model file')
    payload = source.read(info.st_size)
    if len(payload) != info.st_size or source.read(1) or hashlib.sha256(payload).hexdigest() != digest:
        raise ValueError('Checkpoint digest mismatch')
with contextlib.redirect_stdout(sys.stderr):
    import numpy as np, torch, torchaudio
    torch.set_num_threads(1)
    torch.set_num_interop_threads(1)
    torch.manual_seed(0)
    torch.use_deterministic_algorithms(True)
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
    raw = bytearray(frames * channels * 4)
    if sys.stdin.buffer.readinto(raw) != len(raw) or sys.stdin.buffer.read(1):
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
sys.stdout.buffer.write(memoryview(output).cast('B'))
sys.stdout.buffer.flush()
`;
