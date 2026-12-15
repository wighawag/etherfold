---
'@etherfold/core': patch
---

A log whose event has only fixed-size inputs (`address`, `bool`, `uintN`, `intN`, `bytesN`, all named) is decoded by slicing its topics and data, with exactly the answer viem's `decodeEventLog` gives (the same values, types and key order), instead of through viem, which re-hashes the event's signature for every log. Anything it could answer differently (a topic or data length other than the exact one, a `bool` that is not 0 or 1, a small integer that is not a safe number, a topic or data that is not hex, a missing data field) still goes to viem. Decoding, most of a replay, is five to six times faster: re-folding a stored 150-cycle conquest game decodes in 58 instead of 324 ms on a desktop (336 instead of 2,065 at 6x CPU throttling).
