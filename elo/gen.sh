#!/usr/bin/env bash
# Generates blind-test samples. Keys are injected by the session proxy (no env vars needed here).
set -u
TEXT='In 1971, a Japanese musician named Daisuke Inoue built a machine that let anyone sing along to their favourite songs. He never patented it. "I am not an inventor," he said later. "I just put things together." Was that modesty, or a missed fortune?'
JT=$(python3 -I -c 'import json,sys;print(json.dumps(sys.argv[1]))' "$TEXT")
echo '[' > voices.tmp
n=0
add(){ n=$((n+1)); id=$(printf 's%02d' $n); }
el(){ # voiceId name model
  add; curl -sS -m 90 -X POST "https://api.elevenlabs.io/v1/text-to-speech/$1?output_format=mp3_44100_128" -H 'Content-Type: application/json' -d "{\"text\":$JT,\"model_id\":\"$3\"}" -o samples/$id.mp3
  if file samples/$id.mp3 | grep -qiE 'audio|MPEG|ID3'; then echo "{\"id\":\"$id\",\"provider\":\"ElevenLabs\",\"name\":\"$2\",\"model\":\"$3\",\"voiceId\":\"$1\"}," >> voices.tmp; echo "ok $id EL $2 $3"; else echo "FAIL EL $2 $3: $(head -c 200 samples/$id.mp3)"; rm -f samples/$id.mp3; fi; }
ca(){ # voiceId name
  add; curl -sS -m 90 -X POST https://api.cartesia.ai/tts/bytes -H 'Cartesia-Version: 2025-04-16' -H 'Content-Type: application/json' -d "{\"model_id\":\"sonic-3\",\"transcript\":$JT,\"voice\":{\"mode\":\"id\",\"id\":\"$1\"},\"output_format\":{\"container\":\"mp3\",\"sample_rate\":44100,\"bit_rate\":128000},\"language\":\"en\"}" -o samples/$id.mp3
  if file samples/$id.mp3 | grep -qiE 'audio|MPEG|ID3'; then echo "{\"id\":\"$id\",\"provider\":\"Cartesia\",\"name\":\"$2\",\"model\":\"sonic-3\",\"voiceId\":\"$1\"}," >> voices.tmp; echo "ok $id CA $2"; else echo "FAIL CA $2: $(head -c 200 samples/$id.mp3)"; rm -f samples/$id.mp3; fi; }
for v in "JBFqnCBsd6RMkjVDRZzb George" "nPczCjzI2devNBz1zQrb Brian" "onwK4e9ZLuTAKqWW03F9 Daniel" "cjVigY5qzO86Huf0OWal Eric" "Xb7hH8MSUJpSbSDYk0k2 Alice" "pFZP5JQG7iQjIQuC4Bku Lily" "cgSgspJ2msm6clMCkdW9 Jessica" "EXAVITQu4vr4xnSDxMaL Sarah"; do set -- $v; el $1 $2 eleven_v3; done
for v in "JBFqnCBsd6RMkjVDRZzb George" "nPczCjzI2devNBz1zQrb Brian" "Xb7hH8MSUJpSbSDYk0k2 Alice" "pFZP5JQG7iQjIQuC4Bku Lily"; do set -- $v; el $1 $2 eleven_multilingual_v2; done
ca a33f7a4c-100f-41cf-a1fd-5822e8fc253f "Lauren"
ca 5568a7df-e5ab-4442-9fae-2e9ba1b15ad8 "Quentin"
ca b24f41fd-00a3-4cd8-992a-a0c9f13f3ef1 "Clive"
ca d1d9c946-7cfc-4378-85a4-07d09827cb7e "Jolene"
ca 33d406dd-ff6f-4be7-a7f5-8b1ba183b3e4 "Nandi"
ca 8c254787-4eb4-4577-bd3d-fb3c273baea2 "Rowan"
ca 25d7abcb-4d6d-4aca-adce-8a1c85620c8b "Jessica"
ca 273f9ef7-9fc2-4def-88bb-ab108c6249ca "Julia"
sed '$ s/,$//' voices.tmp > voices.json; echo ']' >> voices.json; rm voices.tmp
