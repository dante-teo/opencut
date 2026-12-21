import argparse
import hashlib
import importlib
import io
import json
import os
from pathlib import Path

MUSIC = "vocals drums bass piano acoustic-guitar electric-guitar winds strings keys pitched-percussion sitar effects".split()
SPEECH = ["speaker-1", "speaker-2"]


def music_outputs(prediction, labels):
    if isinstance(prediction, dict):
        return {label: prediction[label] for label in labels}
    if prediction.ndim != 4 or prediction.shape[1] != len(labels):
        raise ValueError("Expected [batch, source, channel, time]")
    return {role: prediction[:, index] for index, role in enumerate(labels)}


def deformer(torch, args):
    package = torch.load(args.source, map_location="cpu", weights_only=False)
    if isinstance(package, torch.nn.Module):
        net = package
    elif isinstance(package.get("model"), torch.nn.Module):
        net = package["model"]
    else:
        if args.factory:
            module, symbol = args.factory.split(":")
            constructor = getattr(importlib.import_module(module), symbol)
            net = constructor(**json.loads(args.kwargs))
        else:
            net = package["klass"](*package.get("args", ()), **package.get("kwargs", {}))
        weights = next((package[k] for k in ("state_dict", "state", "model") if k in package), package)
        net.load_state_dict(weights, strict=True)
    if getattr(net, "samplerate", 44100) != 44100 or getattr(net, "audio_channels", 2) != 2:
        raise ValueError("Expected stereo 44.1 kHz DeFormer")
    labels = args.order or getattr(net, "sources", None) or args.labels or MUSIC
    mapping = dict(zip(MUSIC, args.labels or MUSIC))
    if len(set(mapping.values())) != len(MUSIC):
        raise ValueError("Expected distinct DeFormer sources")
    if len(set(labels)) != len(labels) or not set(mapping.values()).issubset(labels):
        raise ValueError("Missing or duplicate instrument labels")

    class DeFormer(torch.nn.Module):
        def __init__(self):
            super().__init__()
            self.net = net

        def forward(self, mix):
            reference = mix.mean(1, keepdim=True)
            center = reference.mean(-1, keepdim=True)
            scale = reference.std(-1, keepdim=True).clamp_min(1e-7)
            outputs = music_outputs(self.net((mix - center) / scale), labels)
            return {role: outputs[label] * scale + center / len(labels)
                    for role, label in mapping.items()}

    return DeFormer()


def sepformer(torch, source):
    from hyperpyyaml import load_hyperpyyaml

    with (source / "hyperparams.yaml").open() as stream:
        config = load_hyperpyyaml(stream)
    if config.get("sample_rate", 8000) != 8000 or config["num_spks"] != 2:
        raise ValueError("Expected WSJ02Mix")

    class SepFormer(torch.nn.Module):
        def __init__(self):
            super().__init__()
            for name in ("encoder", "masknet", "decoder"):
                module = config.get("modules", config)[name]
                state = torch.load(source / (name + ".ckpt"), weights_only=True, map_location="cpu")
                module.load_state_dict(state, strict=True)
                setattr(self, name, module)

        def forward(self, mix):
            encoded = self.encoder(mix)
            masked = self.masknet(encoded) * encoded.unsqueeze(0)
            decoded = torch.stack([self.decoder(masked[i]) for i in range(2)], dim=-1)
            return torch.nn.functional.pad(decoded, (0, 0, 0, mix.size(1) - decoded.size(1)))

    return SepFormer()


def main():
    parser = argparse.ArgumentParser(description="Convert trusted local separator releases with PyTorch 2.8.0")
    parser.add_argument("backend", choices=["sepformer-wsj02mix", "deformer-s", "deformer-m"])
    parser.add_argument("source", type=Path)
    parser.add_argument("destination", type=Path)
    parser.add_argument("--factory", help="DeFormer module:class for a bare state dictionary")
    parser.add_argument("--kwargs", default="{}", help="JSON constructor arguments")
    parser.add_argument("--order", nargs="+", help="Source axis order for unnamed DeFormer tensors")
    parser.add_argument("--labels", nargs=len(MUSIC), help="DeFormer source names in OpenCut role order")
    args = parser.parse_args()
    os.environ["HF_HUB_OFFLINE"] = "1"
    import torch

    if torch.__version__.split("+")[0] != "2.8.0":
        raise ValueError("Expected PyTorch 2.8.0")
    torch.manual_seed(0)
    torch.use_deterministic_algorithms(True)
    speech = args.backend == "sepformer-wsj02mix"
    roles = SPEECH if speech else MUSIC
    module = (sepformer(torch, args.source) if speech else deformer(torch, args)).float().cpu().eval()
    shape = (1, 48000) if speech else (1, 2, 264600)
    with torch.no_grad():
        sample = torch.randn(shape) * 0.1
        traced = torch.jit.trace(module, sample, strict=False, check_trace=False)
        buffer = io.BytesIO()
        tag = " ".join([args.backend, *roles]).encode()
        torch.jit.save(traced, buffer, _extra_files={"opencut.txt": tag})
        if buffer.tell() > 1073741824:
            raise ValueError("Worker checkpoint limit exceeded")
        buffer.seek(0)
        loaded = torch.jit.load(buffer, map_location="cpu")
        sample = torch.randn(shape) * 0.05
        result = loaded(sample)
        torch.testing.assert_close(result, module(sample))
        tensors = [result] if speech else [result[r] for r in roles]
        for tensor in tensors:
            if tensor.shape != ((1, 48000, 2) if speech else shape) or not torch.isfinite(tensor).all():
                raise ValueError("Invalid exported waveform")
    with args.destination.open("xb") as file:
        file.write(buffer.getbuffer())
    print("OPENCUT_" + args.backend.upper().replace("-", "_") + "_SHA256=" + hashlib.sha256(buffer.getbuffer()).hexdigest())


if __name__ == "__main__":
    main()
