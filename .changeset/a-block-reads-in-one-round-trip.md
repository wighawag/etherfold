---
'@etherfold/state-store-indexeddb': patch
---

`applyBlock` reads in ONE round trip: the writer token, the three block checks and the live row of every key the block touches are issued together and awaited together, instead of one after the other, so a block makes two trips to IndexedDB (its reads, then its writes) whatever its size. On spike 8's board (conquest-bootstrap-spikes) that is 22 trips a block down to 2, and a heavy cycle on a persistent Chromium profile goes from 146 to 63 ms at 6x CPU throttling (89 to 37 at 4x; 24 to 18 unthrottled), the stand-in for a phone. On a Pixel 8a in Chrome, the same game's cycle goes from 493 to 152 ms. What a block writes, refuses and leaves behind is unchanged, a key touched twice in one block included.
