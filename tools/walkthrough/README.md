# The tour in six chapters

A film of the real app, for showing people. It isn't part of the product. To make it again on a Mac:

1. **Film.** Start Designer on a throwaway project, and a Chrome that can be steered (`--remote-debugging-port`, see `take/cdp.mjs`). `node take/rec.mjs take/ch/1a.js` clicks through the app and keeps every picture, pointer move and click in `take/takes/1a/`.
2. **Write.** `tour/script.py` holds what is said for every filmed part. A `|` in a line means: wait until the result is on screen.
3. **Speak.** In `tour/`: `mkdir audio; python voice.py` (`pip install kokoro soundfile "torch==2.8.0"`) records the lines that changed, then `python timeline.py` stretches the pictures to the voice.
4. **Draw.** Copy the five Inter fonts named in `stage.html` next to it. `node render.mjs all 1 2 3 4 5 6` draws the frames, `node render.mjs still 1 20` one moment to look at.
5. **Join.** `swiftc -O -o join main.swift; swiftc -O -o all all.swift; bash make.sh 1 2 3 4 5 6`, then `./all tour.mp4 out1/film.mp4 …` for one long video.
