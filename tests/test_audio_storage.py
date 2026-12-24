import numpy as np
import pytest
from conftest import wav_bytes

from voiceprocessor.pipeline.audio_utils import PCMFramer, pcm16_decode, pcm16_encode, read_wav
from voiceprocessor.pipeline.denoiser import SpectralGate
from voiceprocessor.pipeline.vad import WebRTCVAD
from voiceprocessor.storage.speakers import SpeakerStore


def test_pcm_framer_preserves_32ms_packets():
    audio = (np.arange(2560, dtype=np.float32) / 5000) - 0.25
    raw = pcm16_encode(audio)
    framer = PCMFramer()
    output = []
    for offset in range(0, len(raw), 1024):
        output.extend(framer.feed(raw[offset : offset + 1024]))
    np.testing.assert_array_equal(np.concatenate(output), pcm16_decode(raw))
    assert framer.flush() is None
    assert len(framer.pending) < 640


@pytest.mark.parametrize("packet", [bytes(1), bytes(639), bytes(641), bytes(1026), bytes(10000)])
def test_bad_frames(packet):
    with pytest.raises(ValueError):
        PCMFramer().feed(packet)


def test_wav_format_duration_and_truncation(speech):
    np.testing.assert_allclose(read_wav(wav_bytes(speech), 2), speech, atol=1 / 32768)
    for invalid in [
        b"invalid",
        wav_bytes(speech, rate=48000),
        wav_bytes(speech, channels=2),
        wav_bytes(speech)[:-20],
    ]:
        with pytest.raises(ValueError):
            read_wav(invalid, 2)
    with pytest.raises(ValueError):
        read_wav(wav_bytes(speech), 1)


def test_real_vad_denoiser_silence_and_quiet_noise():
    vad, denoiser = WebRTCVAD(), SpectralGate()
    noise = np.random.default_rng(4).normal(0, 0.00001, (100, 320)).astype(np.float32)
    for frame in noise:
        clean = denoiser.process(frame)
        assert np.isfinite(clean).all()
        assert not vad.is_speech(clean)


def test_store_roundtrip_model_identity_and_windows_names(tmp_path):
    store = SpeakerStore(tmp_path, max_speakers=1)
    store.save("CON", np.array([3, 4], dtype=np.float32), "model-a")
    assert store.list() == ["CON"]
    np.testing.assert_allclose(store.get("CON", "model-a"), [0.6, 0.8])
    with pytest.raises(ValueError, match="re-enroll"):
        store.get("CON", "model-b")
    with pytest.raises(ValueError, match="limit"):
        store.save("another", np.ones(2, dtype=np.float32), "model-a")
    for name in ["../bad", "a/b", "x\\y", "", "hello.world"]:
        with pytest.raises(ValueError):
            store.save(name, np.ones(2, dtype=np.float32), "model-a")
    store.delete("CON")
    with pytest.raises(KeyError):
        store.get("CON", "model-a")


def test_store_multi_prototype_append_and_backward_compat(tmp_path):
    store = SpeakerStore(tmp_path, max_speakers=5)
    store.save("alice", np.array([1, 0], dtype=np.float32), "model-a")
    assert len(store.get_prototypes("alice", "model-a")) == 1
    total = store.save(
        "alice",
        np.array([0.8, 0.6], dtype=np.float32),
        "model-a",
        prototypes=[np.array([0.8, 0.6], dtype=np.float32)],
        append=True,
    )
    assert total == 2
    assert len(store.get_prototypes("alice", "model-a")) == 2
