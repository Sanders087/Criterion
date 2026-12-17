"""Verify the installed detector and both model archives before loading them."""
from hashlib import file_digest
from importlib import metadata
from pathlib import Path
from stat import S_ISREG


# Independently pinned release inputs. Never regenerate hashes from the
# installation being checked, or accept replacements from the environment.
VERSIONS = {
    "natasha": "1.6.0",
    "slovnet": "0.6.0",
    "navec": "0.10.0",
    "presidio-analyzer": "2.2.366",
    "regex": "2026.11.9",
    "numpy": "2.4.6",
}
EMBEDDING = "natasha/data/emb/navec_news_v1_1B_250K_300d_100q.tar"
NER = "natasha/data/model/slovnet_ner_news_v1.tar"
SHA256 = {
    EMBEDDING: "f07270833d78523edc5781538d67038e95b43975e4a7ae757c693b687f9cbfca",
    NER: "16c3343a6572ddf0e2b2fc1923113de15a7f5ca5bde90e780dd590418665603e",
}


def _checked_path(package, name):
    path = Path(package.locate_file(name))
    if not S_ISREG(path.lstat().st_mode):
        raise ValueError()
    with path.open("rb") as stream:
        if file_digest(stream, "sha256").hexdigest() != SHA256[name]:
            raise ValueError()
    return str(path)


def verified_weights() -> tuple[str, str]:
    """Return only the checked paths, in NewsEmbedding, NewsNERTagger order."""
    try:
        for name, expected in VERSIONS.items():
            if metadata.version(name) != expected:
                raise ValueError()
        package = metadata.distribution("natasha")
        return _checked_path(package, EMBEDDING), _checked_path(package, NER)
    except Exception:
        # Filesystem and package errors may contain private installation paths.
        pass
    raise RuntimeError("PII_DETECTOR_INTEGRITY_FAILED")


if __name__ == "__main__":
    try:
        verified_weights()
    except RuntimeError as error:
        raise SystemExit(str(error)) from None
    print("PII_DETECTOR_INTEGRITY_OK")
