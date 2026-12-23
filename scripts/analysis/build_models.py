#!/usr/bin/env python3
"""Rebuilds the three ONNX models of src/features/analysis/models from their MIT sources (no torch needed).

  pip install numpy onnx onnxruntime
  python scripts/analysis/build_models.py <openkeyscan-analyzer checkout> <beat-this-rs checkout>

The weights of key.onnx and beats.onnx are stored as float16 and cast back to float32 when the session loads: half the download, same float32 arithmetic.
"""
import collections, hashlib, io, pathlib, pickle, shutil, sys, zipfile
import numpy as np
import onnx
from onnx import TensorProto, helper, numpy_helper

OUT = pathlib.Path(__file__).resolve().parents[2] / "src/features/analysis/models"


def load_checkpoint(path):
    """Reads the tensors of a torch zip checkpoint with an allowlisted unpickler (nothing else in the file can run)."""
    z = zipfile.ZipFile(path)
    root = z.namelist()[0].split("/")[0]
    dtypes = {"FloatStorage": np.float32, "LongStorage": np.int64}

    class Unpickler(pickle.Unpickler):
        def find_class(self, module, name):
            if (module, name) == ("torch._utils", "_rebuild_tensor_v2"):
                def rebuild(storage, offset, size, stride, *_):
                    n = int(np.prod(size)) if size else 1
                    expected = tuple(int(np.prod(size[i + 1:])) for i in range(len(size)))
                    assert not size or tuple(stride) == expected or 1 in size, "non-contiguous tensor"
                    return storage[offset:offset + n].reshape(size).copy()
                return rebuild
            if (module, name) == ("collections", "OrderedDict"):
                return collections.OrderedDict
            if module == "torch" and name in dtypes:
                return name
            raise pickle.UnpicklingError(f"blocked {module}.{name}")

        def persistent_load(self, pid):
            return np.frombuffer(z.read(f"{root}/data/{pid[2]}"), dtype=dtypes[pid[1]])

    return Unpickler(io.BytesIO(z.read(f"{root}/data.pkl"))).load()


def half(name, array, nodes, inits):
    inits.append(numpy_helper.from_array(array.astype(np.float16), name + "_f16"))
    nodes.append(helper.make_node("Cast", [name + "_f16"], [name], to=TensorProto.FLOAT))


def build_key(checkpoint, out):
    sd = load_checkpoint(checkpoint)
    sd = sd.get("model_state_dict", sd.get("state_dict", sd)) if "conv1.conv.weight" not in sd else sd
    nodes, inits, x = [], [], "cqt"
    for i in range(1, 10):
        p = f"conv{i}."
        w, g, b = sd[p + "conv.weight"], sd[p + "bn.weight"], sd[p + "bn.bias"]
        mean, var = sd[p + "bn.running_mean"], sd[p + "bn.running_var"]
        s = g / np.sqrt(var + 1e-5)  # batch norm folded into the convolution
        half(f"w{i}", w * s[:, None, None, None], nodes, inits)
        inits.append(numpy_helper.from_array((b - mean * s).astype(np.float32), f"b{i}"))
        k = w.shape[2]
        nodes.append(helper.make_node("Conv", [x, f"w{i}", f"b{i}"], [f"c{i}"], kernel_shape=[k, k], pads=[k // 2] * 4))
        nodes.append(helper.make_node("Elu", [f"c{i}"], [f"e{i}"], alpha=1.0))
        x = f"e{i}"
        if i in (2, 4, 6):
            nodes.append(helper.make_node("MaxPool", [x], [f"p{i}"], kernel_shape=[2, 2], strides=[2, 2]))
            x = f"p{i}"
    nodes.append(helper.make_node("GlobalAveragePool", [x], ["gap"]))
    nodes.append(helper.make_node("Flatten", ["gap"], ["logits"], axis=1))
    graph = helper.make_graph(nodes, "openkeyscan3", [helper.make_tensor_value_info("cqt", TensorProto.FLOAT, [1, 1, 105, "time"])],
                              [helper.make_tensor_value_info("logits", TensorProto.FLOAT, [1, 24])], inits)
    model = helper.make_model(graph, opset_imports=[helper.make_opsetid("", 17)], ir_version=8)
    onnx.checker.check_model(model)
    onnx.save(model, out)


def shrink(src, out):
    model = onnx.load(src)
    g, nodes, inits = model.graph, [], []
    for t in g.initializer:
        a = numpy_helper.to_array(t)
        if a.dtype == np.float32 and a.size > 256 and np.abs(a).max() < 65000:
            half(t.name, a, nodes, inits)
        else:
            inits.append(t)
    old = list(g.node)
    del g.node[:], g.initializer[:]
    g.node.extend(nodes + old)
    g.initializer.extend(inits)
    onnx.checker.check_model(model)
    onnx.save(model, out)


if __name__ == "__main__":
    key_repo, beat_repo = map(pathlib.Path, sys.argv[1:3])
    OUT.mkdir(parents=True, exist_ok=True)
    build_key(key_repo / "checkpoints/openkeyscan3.pt", OUT / "key.onnx")
    shrink(beat_repo / "models/beat_this_small.onnx", OUT / "beats.onnx")
    shutil.copyfile(beat_repo / "models/mel_spectrogram.onnx", OUT / "mel.onnx")
    for f in sorted(OUT.glob("*.onnx")):
        print(f.name, f.stat().st_size, hashlib.sha256(f.read_bytes()).hexdigest())
