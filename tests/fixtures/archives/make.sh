#!/usr/bin/env bash
# Rebuilds the archive fixtures for tests/unit/health-pass-rule.test.ts (RAR4 sets that pass),
# tests/unit/encrypted-7z.test.ts (7z with an encrypted header) and tests/unit/health-video-length.test.ts (a film's length).
# Real archives from 7-Zip (those here: p7zip 16.02, the encrypted-*.7z 7-Zip 26.00; a rerun makes every one with the
# 7z on the PATH), RAR 7.23 for RAR5 and RAR 6.24 for
# RAR4 (RAR 7 no longer writes RAR4; both from rarlab.com, looked for under
# ~/.local/share/rarlab, or set RAR / RAR4) and Info-ZIP, holding a small
# made-up "Movie.mkv", and a real pack's 8 episode names in its folder (made-up bytes; the
# names as AltMount lists them), and two
# releases with no file for the asked episode (made-up bytes; the names as the Health check and AltMount
# list them): a RAR5 set with one file
# S01E01-E10 in its folder, and a 7z with only the NCED and NCOP under Extras; and
# a made-up episode, Show.S01E01, as a 7z and a RAR5 set, the first archive of a season pack of one per episode; and
# a season pack of 4 episodes in one RAR5 set.
# encrypted-iv-like-files-info.7z is kept, not remade: it was found by making
#   7z a -mx0 -psecret -mhe=on encrypted-iv-like-files-info.7z Movie.mkv Extra01.txt
# again and again until its data's IV, which 7-Zip picks at random, held 05 01 00 (as a file list starts), about 1
# archive in 70.
# Run from this folder: bash make.sh
set -euo pipefail
RAR=${RAR:-$HOME/.local/share/rarlab/rar/rar}
RAR4=${RAR4:-$HOME/.local/share/rarlab/624/rar/rar}
work=$(mktemp -d); trap 'rm -rf "$work"' EXIT
head -c 3000 /dev/urandom > "$work/Movie.mkv"
head -c 1000 /dev/urandom > "$work/Movie.rar"
printf 'Movie frame %.0s' $(seq 250) > "$work/Packable.mkv"   # compresses, so RAR really packs it
for i in $(seq -w 1 30); do head -c 40 /dev/urandom > "$work/Extra$i.txt"; done
bloom=Soul.Mate.S01.720p.NF.WEB-DL.DDP5.1.H.264-BLOOM
mkdir "$work/$bloom"
for e in 01.The.Gravity.of.Fate 02.Can.We.Save.Our.Souls 03.Deep.in.the.Hearts.Mirror 04.Our.Sandcastle \
         05.Rebirth.of.a.Soul 06.The.Galactic.Railroad 07.Because.of.Love 08.Soul.Mate; do
  head -c 300 /dev/urandom > "$work/$bloom/Soul.Mate.S01E$e.720p.NF.WEB-DL.DDP5.1.H.264-BLOOM.mkv"
done
ivy='Star Wars Clone Wars (2003) S01 1080p WEBRip 10bit EAC3 2 0 x265-iVy'
mkdir "$work/$ivy" "$work/Extras"
head -c 30000 /dev/urandom > "$work/$ivy/Star.Wars.Clone.Wars.S01E01-E10.Chapter.I.-Chapter.X.1080p.WEBRip.10bit.EAC3.2.0.x265-iVy.mkv"
head -c 300 /dev/urandom > "$work/Extras/[TrashEnthusiast] Rent-a-Girlfriend - NCED (BD Remux 1080p FLAC) [7FAEAD98].mkv"
head -c 300 /dev/urandom > "$work/Extras/[TrashEnthusiast] Rent-a-Girlfriend - NCOP (BD Remux 1080p FLAC) [1BD7D6C4].mkv"
head -c 1500 /dev/urandom > "$work/Show.S01E01.1080p.WEB.H264-GRP.mkv"
for e in 1 2 3 4; do head -c 3000 /dev/urandom > "$work/Show.S01E0$e.2160p.WEB.H265-GRP.mkv"; done
# A film's first bytes that give its length: a Matroska head of 121.5 minutes (tests/integration/parity/fake-video.mjs)
node --input-type=module -e "import { mkvHead } from '$PWD/../../integration/parity/fake-video.mjs'; process.stdout.write(mkvHead(7290))" > "$work/Film.2026.1080p.BluRay.H264-GRP.mkv"
for f in ./*.7z ./*.7z.0* ./*.zip ./*.rar ./*.r0?; do [ "$f" = ./encrypted-iv-like-files-info.7z ] || rm -f "$f"; done
here=$PWD
(
  cd "$work"
  7z a -bd -mx0 "$here/stored.7z" Movie.mkv                         # Copy, plain header
  7z a -bd -mx0 "$here/stored-packed-header.7z" Movie.mkv Extra*.txt # Copy, LZMA-packed header
  7z a -bd -mx0 -v1k "$here/stored-split.7z" Movie.mkv               # Copy, split in volumes
  7z a -bd -mx5 "$here/compressed.7z" Movie.mkv                     # LZMA2
  7z a -bd -mx0 -psecret "$here/encrypted.7z" Movie.mkv             # Copy + AES, names readable
  7z a -bd -mx0 -psecret -mhe=on "$here/encrypted-names.7z" Movie.mkv # AES header too
  # 7z whose end header is encrypted (made with 7-Zip 26.00; two files, so 7-Zip packs the header unless told not to):
  7z a -bd -mx0 -psecret -mhe=on "$here/encrypted-packed-header.7z" Movie.mkv Extra01.txt             # AES + LZMA header
  7z a -bd -mx0 -psecret -mhe=on -mhc=off "$here/encrypted-plain-header.7z" Movie.mkv Extra01.txt     # AES-only header
  7z a -bd -mx5 -psecret -mhe=on "$here/encrypted-compressed.7z" Packable.mkv Extra01.txt             # LZMA2 + AES
  7z a -bd -mx0 "-p secret" -mhe=on "$here/encrypted-space-password.7z" Movie.mkv Extra01.txt          # password " secret"
  7z a -bd -mx0 "-psécret" -mhe=on "$here/encrypted-accent-password.7z" Movie.mkv Extra01.txt          # password "sécret" (a UTF-8 locale)
  7z a -bd -mx0 "$here/nested.7z" Movie.rar                         # an archive inside
  7z a -bd -mx0 -v1k "$here/soul-mate-bloom.7z" "$bloom"           # Copy, split, a folder of 8 episodes
  7z a -bd -mx0 "$here/rent-a-girlfriend-extras.7z" Extras         # Copy, one file: a folder of 2 extras
  7z a -bd -mx0 "$here/show-s01e01.7z" Show.S01E01.1080p.WEB.H264-GRP.mkv # one episode
  zip -q -0 "$here/stored.zip" Movie.mkv
  "$RAR" a -idq -ma5 -m0 -v1k "$here/rar5-stored.rar" Movie.mkv     # .part1.rar ... .part4.rar
  "$RAR" a -idq -ma5 -m3 "$here/rar5-compressed.rar" Packable.mkv
  "$RAR" a -idq -ma5 -m0 -psecret "$here/rar5-encrypted.rar" Movie.mkv     # data encrypted, names readable
  "$RAR" a -idq -ma5 -m0 -hpsecret "$here/rar5-encrypted-names.rar" Movie.mkv # headers encrypted too
  "$RAR" a -idq -ma5 -m0 "$here/rar5-nested.rar" Movie.rar
  "$RAR" a -idq -ma5 -m0 -v6k "$here/star-wars-ivy.rar" "$ivy"     # .part1.rar ...: a folder of 1 file, which fills the set as a real one does
  "$RAR" a -idq -ma5 -m0 -v1k "$here/show-s01e01.rar" Show.S01E01.1080p.WEB.H264-GRP.mkv # .part1.rar, .part2.rar
  "$RAR" a -idq -ma5 -m0 -v2k "$here/show-s01-pack.rar" Show.S01E0[1-4].2160p.WEB.H265-GRP.mkv # 4 episodes in one set; a part's header names one
  "$RAR" a -idq -ma5 -m0 -v2k "$here/film-length.rar" Film.2026.1080p.BluRay.H264-GRP.mkv # .part1.rar, .part2.rar: a film of 121.5 min
  7z a -bd -mx0 "$here/film-length.7z" Film.2026.1080p.BluRay.H264-GRP.mkv # the same film, stored, its video first
  "$RAR4" a -idq -ma4 -m0 -v1k -vn "$here/rar4-stored.rar" Movie.mkv # old style: .rar, .r00, .r01 ...
  "$RAR4" a -idq -ma4 -m0 "$here/rar4-stored-single.rar" Movie.mkv     # one part, no volumes
  "$RAR4" a -idq -ma4 -m3 "$here/rar4-compressed.rar" Packable.mkv
  "$RAR4" a -idq -ma4 -m0 -psecret "$here/rar4-encrypted.rar" Movie.mkv     # data encrypted, names readable
) > /dev/null
ls -l
