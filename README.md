# Previz Studio

3DGS 장면(.ply)을 올리고, 썸네일·목록으로 모아 보고, 가볍게 둘러보며 카메라 앵글(화면비 · 렌즈 mm)을 잡는 도구.
이 컴퓨터에서(`server.py`) 또는 온라인으로(GitHub Pages + Cloudflare R2, [SETUP.md](SETUP.md)) 같은 화면으로 씁니다.

## 이 컴퓨터에서 실행

```
C:\Users\iwant\anaconda3\python.exe C:\3DGS_VR_Project\Previz\server.py
```

브라우저에서 **http://localhost:8090** 을 엽니다.

## 다른 컴퓨터(집)에서 이어서 작업

- **보기·올리기만**: 어디서든 https://alpineotter-boku.github.io/previz/ 를 열면 됩니다(올리기·이름 바꾸기·삭제는 업로드 키 입력).
- **코드 작업**: Git과 Python 3(추가 패키지 없음)만 있으면 됩니다.
  ```
  git clone https://github.com/Alpineotter-boku/previz.git
  cd previz
  python server.py
  ```
  http://localhost:8090 의 로컬 라이브러리는 그 컴퓨터에서 새로 시작합니다(이 컴퓨터의 `library/` 폴더는 올라가지 않음).
  작업 전 `git pull`, 끝나면 커밋·푸시해서 두 컴퓨터를 맞춥니다.
- Claude Code로 이어 할 때는 저장소의 `CLAUDE.md`에 구조, 주의할 점, 진행 상황이 정리되어 있어 자동으로 읽힙니다.
- 업로드 키는 어디에도 적혀 있지 않습니다. 직접 기억해 두세요(잊으면 Cloudflare의 Worker 설정에서 새로 정하면 됩니다).

## 쓰는 법

- **올리기**: `PLY 올리기` 버튼, 또는 .ply 파일을 창에 끌어다 놓기. 브라우저가 슈퍼스플랫과 같은 단계별 스트리밍 형식으로 바꾼 뒤 올립니다(1.2 GB PLY 약 1분 30초, 그래픽 카드 사용).
- **보기 방식**: 오른쪽 위 아이콘으로 썸네일 / 목록 전환.
- **카드의 ⋯**: 이름 바꾸기, 삭제(이 컴퓨터: `library/_trash`로 옮김 / 온라인: 지움).
- **뷰어**: 슈퍼스플랫 뷰어(PlayCanvas)와 같은 화면·조작. 1 궤도 · 2 비행 · 3 걷기, WASD + E 위 / Q 아래, F 맞추기, R 처음 시점, H 조작법.
  도구 막대에 카메라 모드 · 표지 저장(지금 화면을 표지와 시작 시점으로)을 더했습니다.
- **카메라 모드**(C 키): 화면비와 렌즈(mm)를 고르면 그 프레임만 밝게 보입니다. ← → 로 렌즈 변경, Esc로 나가기.
  센서는 Super 35(가로 24.89 mm) 기준입니다.
- **해 동선**(도구 막대의 해 아이콘): 고른 날짜의 해 길, 시각 눈금, 그 시각의 해 위치, 하지·동지 길, 지평선과 방위(N 빨강).
  장면마다 한 번: ① 원본 영상·사진(Insta360 .insv, 휴대폰 .mov/.mp4, JPEG/HEIC)에서 GPS 읽기 또는 위도·경도 입력
  (파일은 올라가지 않고 브라우저에서 GPS만 읽음) ② 북쪽을 바라보고 "지금 보는 방향을 북쪽으로" → 막대로 미세 조정.
  장면의 빛은 촬영 때 그대로이고, 이 기능은 해가 어디 있을지만 보여 줍니다.

## 왜 가벼운가 (슈퍼스플랫과 같은 방식)

- PLY를 **LOD + SOG** 형식으로 바꿉니다: 장면을 덩어리로 나누고, 덩어리마다 세밀함 단계(원본 → 1/2 → 1/4 …)를 WebP 이미지로 압축해 둡니다. 크기는 원본 PLY의 약 1/10.
- 뷰어는 보이는 곳의 필요한 단계만 내려받고 그립니다. 그래서 큰 장면도 처음 화면이 빨리 뜨고, 프레임이 높습니다.
- 시점에 따라 변하는 색(SH)은 빼고 기본 색만 둡니다. 브라우저에서 SH 압축이 너무 오래 걸려서입니다(화면 차이는 반사가 강한 곳에서만 약간).
- 노트북에 그래픽 카드가 두 개면, Windows 설정 → 디스플레이 → 그래픽에서 브라우저를 **고성능**으로 두면 더 빠릅니다.

## 파일

| 파일 | 역할 |
|---|---|
| index.html · library.js · style.css | 라이브러리 화면 |
| viewer.html · viewer.js · viewer.css | 뷰어(슈퍼스플랫 뷰어 위에) + 카메라 모드 · 표지 저장 |
| sun.js · geo.js | 해 동선 오버레이, GPS 읽기(영상·사진), 해 위치 계산 |
| vendor/st/convert-lod.js | PLY → LOD·SOG 변환 (브라우저 안, `tools/convert-lod.src.js`에서 빌드) |
| api.js · config.js | 라이브러리 API (로컬/온라인 공통), 어느 서버를 쓸지 |
| server.py | 이 컴퓨터의 라이브러리 서버 (`library/` 폴더) |
| worker/ | 온라인 라이브러리: Cloudflare Worker + R2 (`dev.mjs`: 로컬 시험용) |
| vendor/pc · vendor/st | PlayCanvas 엔진, SuperSplat 뷰어, splat-transform (MIT) |
| tools/build.mjs | vendor/ 다시 만들기 |

## vendor 다시 만들기 (라이브러리 버전을 올릴 때만)

```
mkdir _deps; cd _deps; npm init -y; npm install playcanvas@2.24.3 @playcanvas/splat-transform@3.13.1 @playcanvas/supersplat-viewer@1.44.0 esbuild@0.25.12
cd ..; node tools/build.mjs
```

첫 버전 형식(.splat)으로 올린 장면은 새 뷰어에서 열리지 않습니다. 원본 PLY를 다시 올려 주세요.
