# The walkthrough video

`film/` is a page that plays it: `script.js` holds every line that is said and shown. To make the video again on a Mac:

1. `python tools/walkthrough/make_voice.py` records the lines that changed (see the top of that file).
2. In an empty folder with a `frames` folder in it, with `FILM` set to the full path of `film`: `for k in 0 1 2 3 4 5; do node render.mjs $k 6 & done; wait`
3. `python voice.py` (needs numpy and soundfile), then `swiftc main.swift -o join` and `./join frames voice.m4a walkthrough.mp4`
