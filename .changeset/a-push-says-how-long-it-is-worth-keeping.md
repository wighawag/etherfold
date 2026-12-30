---
'@etherfold/triggers': minor
'@etherfold/platform-nodejs-triggers': minor
---

- `pushAction` sends a `ttl` with each push: what is left of the delivery's life (an hour from the match by default), in whole seconds. push-notification-server keeps a message for a device it cannot reach for a day since its 0.6.0, so a phone switched on in the evening was shown the whole day's notifications, which this service itself calls worthless after an hour. A delivery that never expires sends none, and an older server ignores it. An action adapter of your own is given the same as `remainingMs`, beside `signal`.
- A retry waits the LONGER of the target's `Retry-After` and the policy's own backoff. `Retry-After` alone used to decide, so a target asking for 0 or 1 second was tried again at once, and its attempts were spent in seconds.
