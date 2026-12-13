"""OpenCut raw RGB worker for the pinned MLX-Gen SwiftVR streaming API."""
import fcntl
import math
import os
import re
import sys
from contextlib import nullcontext
from importlib.metadata import version
from itertools import groupby, islice
from pathlib import Path


def read_frames(timing, source, frame_bytes, count, scale, ticks, tolerance, cuts, limit):
    start = 0
    for index in range(count):
        match = re.match(r"frame:\s*(\d+)\s+pts:\s*(-?\d+)", timing.readline())
        score_line = timing.readline()
        if not match or int(match[1]) != index or not score_line.startswith("lavfi.scd.score="):
            raise ValueError("SwiftVR requires decoded frame timestamps and scene scores.")
        score = float(score_line.split("=")[1])
        pts = int(match[2])
        if not index:
            origin = pts
        if not math.isfinite(score) or abs(pts - origin - index * ticks * 1e6 / scale) > tolerance:
            raise ValueError("SwiftVR needs constant frame cadence. Apply a frameRate recipe first.")
        # Restart temporal state at cuts and before the rotary table runs out.
        # Only real scene boundaries belong in the texture audit.
        cut = index > 0 and score >= 8
        if cut and cuts:
            print(index, file=cuts)
        if cut or index - start == limit:
            start = index
        data = source.read(frame_bytes)
        if len(data) != frame_bytes:
            raise ValueError("Truncated SwiftVR frame.")
        yield start, data
    if timing.readline() or source.read(1):
        raise ValueError("Unexpected extra SwiftVR frames.")


def chunks(frames, length):
    """One frame of lookahead distinguishes a full chunk from a padded tail."""
    size = length + 4  # The first chunk includes the codec's warm-up frames.
    pending = list(islice(frames, size + 1))
    if not pending:
        return
    while len(pending) > size:
        yield pending[:size], False, 0
        pending = pending[size:]
        size = length
        pending.extend(islice(frames, size))

    # SwiftVR needs 4n + 1 frames. Only the final decode drops padding,
    # even when the repeated frames straddle a chunk boundary.
    padding = (1 - len(pending)) % 4
    pending.extend([pending[-1]] * padding)
    if len(pending) > size:
        yield pending[:size], False, 0
        pending = pending[size:]
    yield pending, True, padding


def restore(model, frames, width, height, output):
    import mlx.core as mx
    from PIL import Image
    from mflux.models.swiftvr.streaming.chunk import ChunkSpec, ChunkType
    from mflux.models.swiftvr.streaming.streaming_dit import StreamingDiT
    from mflux.models.swiftvr.streaming.streaming_reae import ReAEStreamingCodec
    from mflux.models.swiftvr.variants.upscale.swiftvr_util import SwiftVRUtil

    settings = model.runtime_settings
    length = settings.clip_len
    h, w = SwiftVRUtil.padded_canvas(height, width)
    codec = ReAEStreamingCodec(model.reae, decode_slice_latents=1, clear_cache_each_slice=True)
    dit = StreamingDiT(model.transformer, dit_overlap=0,
                       inference_timestep=settings.inference_timestep, clear_cache_each_block=True)
    latent_count = length // 4
    previous = None
    consumed = written = 0
    for i, (batch, last, padding) in enumerate(chunks(frames, length)):
        kind = ChunkType.LAST if last else (ChunkType.MIDDLE if i else ChunkType.FIRST)
        spec = ChunkSpec(kind, consumed, len(batch), len(batch) // 4 if last else 0, i, i == 0)
        consumed += len(batch) - padding
        pixels = model._chunk_pixels(
            frames=[Image.frombytes("RGB", (width, height), frame) for frame in batch],
            spec=spec, padded_height=h, padded_width=w)
        latents = model._to_latent_bcfhw(codec.encode_chunk(pixels, spec))
        del pixels
        if last:
            result = dit.denoise_last_chunk(latents, spec, model.prompt_embeds,
                                            previous_latents=previous, chunk_latent_frames=latent_count)
        else:
            result = dit.denoise(latents, model.prompt_embeds)
            previous = model._carry_tail(latents, latent_count)
        for decoded in codec.iter_decode_chunk(model._to_latent_bthwc(result), spec):
            rgb = model._to_uint8_frames(decoded, height, width)
            if last:
                rgb = rgb[:consumed - written]
            output.write(rgb.tobytes())
            written += len(rgb)
        del result, latents, batch
        mx.clear_cache()
        model._assert_post_chunk_memory_health(padded_height=h, padded_width=w, enforce_peak_budget=True)
    if written != consumed:
        raise ValueError("SwiftVR output frame count mismatch.")


def main(output):
    model_path, *args = sys.argv[1:]
    width, height, count, scale, ticks = map(int, args[:5])
    tolerance = float(args[5])
    os.environ["HF_HUB_OFFLINE"] = "1"
    if version("mlx-gen") != "0.41.1":
        raise RuntimeError("OpenCut SwiftVR requires mlx-gen==0.41.1.")
    import mlx.core as mx
    from mflux.models.swiftvr.variants.upscale.swiftvr import SwiftVR
    from mflux.models.swiftvr.variants.upscale.swiftvr_util import SwiftVRUtil

    # Keep the lock until all frames have been written.
    with open(Path(sys.prefix) / ".opencut.lock", "a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        mx.set_cache_limit(1024 ** 3)
        model = SwiftVR(model_path=model_path)
        positions = model.model_config.transformer_overrides["rope_max_seq_len"]
        limit = SwiftVRUtil.max_supported_source_frames(positions)
        with os.fdopen(3) as timing, (open(args[6], "x") if len(args) > 6 else nullcontext()) as cuts:
            frames = read_frames(timing, sys.stdin.buffer, width * height * 3,
                                 count, scale, ticks, tolerance, cuts, limit)
            for _, window in groupby(frames, key=lambda item: item[0]):
                restore(model, (frame for _, frame in window), width, height, output)
                mx.clear_cache()


if __name__ == "__main__":
    output = sys.stdout.buffer
    sys.stdout = sys.stderr
    main(output)
