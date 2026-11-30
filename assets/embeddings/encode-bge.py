"""Offline BGE inference. The Node caller prepares query instructions and caches vectors."""
import json
import os
from pathlib import Path
import sys

import numpy as np
import onnxruntime as ort
from tokenizers import Tokenizer


def main():
    directory = Path(sys.argv[1])
    texts = json.load(sys.stdin)
    tokenizer = Tokenizer.from_file(str(directory / "tokenizer.json"))
    tokenizer.enable_truncation(max_length=512)
    tokenizer.enable_padding(pad_id=tokenizer.token_to_id("[PAD]"), pad_token="[PAD]")

    options = ort.SessionOptions()
    options.intra_op_num_threads = min(4, os.cpu_count() or 1)
    options.inter_op_num_threads = 1
    session = ort.InferenceSession(
        str(directory / "model.onnx"), sess_options=options, providers=["CPUExecutionProvider"]
    )
    inputs = [item.name for item in session.get_inputs()]
    fields = {"input_ids": "ids", "attention_mask": "attention_mask", "token_type_ids": "type_ids"}
    for offset in range(0, len(texts), 16):
        tokens = tokenizer.encode_batch(texts[offset:offset + 16])
        batch = {key: np.array([getattr(row, fields[key]) for row in tokens], dtype=np.int64) for key in inputs}
        hidden = session.run(["last_hidden_state"], batch)[0]
        vectors = hidden[:, 0, :]  # This model uses CLS pooling, followed by L2 normalization.
        vectors = vectors / np.maximum(np.linalg.norm(vectors, axis=1, keepdims=True), 1e-12)
        for vector in vectors:
            print(json.dumps(vector.tolist(), allow_nan=False, separators=(",", ":")))


if __name__ == "__main__":
    main()
