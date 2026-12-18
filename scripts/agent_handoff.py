"""Exchange a bounded reference to a local DevBrain checkpoint. Never grants access."""

import argparse
import hashlib
import json
import sys
from pathlib import Path

if __package__:
    from . import devbrain_memory as memory
else:
    import devbrain_memory as memory


def encode(value):
    return json.dumps(value, sort_keys=True, separators=(",", ":"), allow_nan=False)


def reference(task, revision):
    memory.ident(task, "task_id")
    root, base = memory.context()
    with memory.locked(base):
        rows, errors = memory.records(base)
        event, valid = memory.task_chain(rows, task)
        if errors or not valid or not event or event["revision"] != revision:
            raise ValueError
        view = memory.recall(root, base, {"task_id": task})
        if view["status"] != "OK" or view["conflicts"] or view["task_error"]:
            raise ValueError
        head = memory.git("rev-parse", "HEAD", cwd=root)
        if event["head"] != head or memory.git("status", "--porcelain", cwd=root):
            raise ValueError
        cp = view["checkpoint"]
        if cp["status"] != "handed_off" or not cp["goal"] or not cp["next_step"]:
            raise ValueError
        if not cp["allowed_paths"] or not cp["denied_paths"]:
            raise ValueError
        return {
            "schema": 1,
            "task_id": task,
            "revision": revision,
            "head": head,
            "checkpoint_sha256": hashlib.sha256(encode(cp).encode()).hexdigest(),
            "allowed_count": len(cp["allowed_paths"]),
            "blocker_count": len(cp["blockers"]),
        }


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("action", choices=("export", "verify"))
    parser.add_argument("--task", required=True)
    parser.add_argument("--revision", required=True, type=int)
    parser.add_argument("--packet-file", type=Path, help="Verify a private local packet instead of stdin")
    args = parser.parse_args()
    if args.packet_file is not None and args.action != "verify":
        parser.error("--packet-file is only valid for verify")
    try:
        expected = encode(reference(args.task, args.revision))
        if args.action == "export":
            print(expected)
        else:
            if args.packet_file is None:
                packet = sys.stdin.buffer.read(1025)
            else:
                if args.packet_file.is_symlink() or not args.packet_file.is_file():
                    raise ValueError
                with args.packet_file.open("rb") as source:
                    packet = source.read(1025)
            if len(packet) > 1024 or packet.decode("ascii").strip() != expected:
                raise ValueError
            print("Checkpoint matched. Recall the exact task and review scope before editing.")
    except (memory.MemError, ValueError, OSError, KeyError, TypeError, RecursionError):
        print("Handoff blocked. Check task, revision, conflicts, clean HEAD and scope.", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
