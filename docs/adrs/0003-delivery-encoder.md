# Try hardware encoding first for MP4 delivery

The CLI and SDK default to `auto` so a caller can use the hardware encoder
without knowing which sessions the machine supports. A codec listed by
FFmpeg can still fail at the requested dimensions or frame rate. Test the
actual configuration with two synthetic frames before encoding the timeline.

If that probe fails, check the software encoder and report the hardware
failure. An explicit encoder request must succeed on that backend. A failure
during the full encode stops the render so a long export cannot silently
restart with different rate control.

Automatic selection trades repeatability across machines for access to
available hardware. Include the resolved encoder and effective settings in
encoded picture identity. Preserve the original delivery and report for
[exact rebuild checks](../PRODUCT.md#compare-an-exact-rebuild). Keep
[compositor selection](0002-picture-backends.md) independent.
