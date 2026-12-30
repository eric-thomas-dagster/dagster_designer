# make.sh <n…> : one video for each chapter
cd "$(dirname "$0")"
for n in "$@"; do (mkdir -p out$n; afconvert -f m4af -d aac@48000 -b 128000 c$n.wav out$n/v.m4a; ./join frames$n out$n/v.m4a out$n/film.mp4; ls -l out$n/film.mp4 | awk '{print $5/1e6 " MB"}') & done; wait
