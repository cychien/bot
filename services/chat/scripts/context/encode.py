import json
import sys
from pathlib import Path

import numpy as np
import onnxruntime as ort
from tokenizers import Tokenizer

root = Path(sys.argv[1])
tokenizer = Tokenizer.from_file(str(root / "tokenizer.json"))
options = ort.SessionOptions()
options.intra_op_num_threads = 4
model = ort.InferenceSession(
    str(root / "sentence_transformers_quantized.onnx"),
    options,
    providers=["CPUExecutionProvider"],
)


def encode(text):
    ids = np.array([tokenizer.encode(text).ids], dtype="int64")
    inputs = {"input_ids": ids, "attention_mask": np.ones_like(ids)}
    vector = model.run(["sentence_embedding"], inputs)[0][0]
    return (vector / np.linalg.norm(vector)).tolist()


json.dump([encode(text) for text in json.load(sys.stdin)], sys.stdout)
