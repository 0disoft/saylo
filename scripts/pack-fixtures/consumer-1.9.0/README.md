# Frozen Saylo 1.9.0 consumer

The catalogs and boot payloads in `frozen/` were produced with the six published 1.9.0 tarballs verified against [the release approval](../../../releases/1.9.0.json). They cover HTTP catalog release formats v1, v2 and v3 and their expanded, compact and revision boot snapshots. The fixture boots in French, then loads the base-language fallback for a lazy namespace.

`verify.mjs` builds and runs the same typed consumer with the original registry release and with each candidate. It uses the checked-in artifact bytes. To reproduce those bytes separately, place this fixture in an isolated npm app with the approved 1.9.0 tarballs and Vite 8 installed, and run `node consumer-1.9.0/freeze.mjs`. The producer checks the installed core and Vite package versions.
