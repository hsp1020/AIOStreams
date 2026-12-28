#!/bin/sh
# Build-only: extend AIOStreams' fixed fallback videos without changing
# their original notice text, animation, aspect ratio or playback routes.
set -eu

source_dir=${1:?source directory required}
output_dir=${2:?output directory required}
enum_file=${3:?StaticFiles enum required}

# Keep this explicit allowlist in sync with StaticFiles. Fail rather than
# inadvertently rewriting an unrelated static video or missing a new notice.
names='200.mp4
401.mp4
403.mp4
429.mp4
500.mp4
content_proxy_limit_reached.mp4
download_failed.mp4
downloading.mp4
no_matching_file.mp4
payment_required.mp4
store_limit_exceeded.mp4
unavailable_for_legal_reasons.mp4'
expected=$(printf '%s\n' "$names" | sort)
actual=$(sed -n "s/^[[:space:]]*[A-Z_][A-Z_]* = '\([^']*\.mp4\)',$/\1/p" "$enum_file" | sort)
if [ "$actual" != "$expected" ]; then
  echo 'StaticFiles notice allowlist changed; review before encoding.' >&2
  exit 1
fi

work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT HUP INT TERM
mkdir -p "$output_dir"

probe() {
  ffprobe -v error -show_entries "$1" -of default=noprint_wrappers=1:nokey=1 "$2"
}

for name in $names; do
  src="$source_dir/$name"
  encoded="$work/source.mp4"
  dst="$work/$name"
  # Existing notice assets have one 1fps H.264 video stream and no audio.
  # Preserve content and dimensions; never silently strip an added track.
  [ -f "$src" ]
  [ "$(probe stream=codec_type "$src")" = video ]
  [ "$(probe stream=avg_frame_rate "$src")" = 1/1 ]
  dimensions=$(probe stream=width,height "$src")

  # Encode the original short source once, then repeat encoded packets.
  # No low-frame-rate animation changes, downscaling, runtime transcoding,
  # or audio synthesis. Baseline H.264 works with hardware decoders.
  ffmpeg -nostdin -hide_banner -loglevel error -y -i "$src" \
    -map 0:v:0 -an -c:v libx264 -preset slow -crf 36 \
    -pix_fmt yuv420p -profile:v baseline -g 120 -keyint_min 120 \
    -sc_threshold 0 -movflags +faststart "$encoded"
  ffmpeg -nostdin -hide_banner -loglevel error -y -stream_loop -1 -i "$encoded" \
    -map 0:v:0 -an -c:v copy -t 3600 -movflags +faststart "$dst"

  # Validate actual MP4 duration and complete sample count, codec, dimensions,
  # and track count before publishing the generated file to the Docker stage.
  [ "$(probe format=duration "$dst")" = 3600.000000 ]
  [ "$(probe stream=duration "$dst")" = 3600.000000 ]
  [ "$(probe stream=nb_frames "$dst")" = 3600 ]
  [ "$(probe stream=codec_type "$dst")" = video ]
  [ "$(probe stream=codec_name "$dst")" = h264 ]
  [ "$(probe stream=avg_frame_rate "$dst")" = 1/1 ]
  [ "$(probe stream=width,height "$dst")" = "$dimensions" ]
  printf '%s: %s bytes, 3600 seconds\n' "$name" "$(wc -c < "$dst")"
  rm -f "$encoded"
done

for name in $names; do
  cp "$work/$name" "$output_dir/$name"
done
