# Previz Studio

3DGS 장면(.ply)을 올리고, 썸네일·목록으로 모아 보고, 가볍게 둘러보며 카메라 앵글(화면비 · 렌즈 mm)을 잡는 도구.
이 컴퓨터에서(`server.py`) 또는 온라인으로(GitHub Pages + Cloudflare R2, [SETUP.md](SETUP.md)) 같은 화면으로 씁니다.

## 이 컴퓨터에서 실행

```
C:\Users\iwant\anaconda3\python.exe C:\3DGS_VR_Project\Previz\server.py
```

브라우저에서 **http://localhost:8090** 을 엽니다.

## 쓰는 법

- **올리기**: `PLY 올리기` 버튼, 또는 .ply 파일을 창에 끌어다 놓기. 브라우저가 둘러보기용 가벼운 파일로 바꾼 뒤 올립니다(2 GB PLY 약 10초).
- **보기 방식**: 오른쪽 위 아이콘으로 썸네일 / 목록 전환.
- **카드의 ⋯**: 이름 바꾸기, 삭제(이 컴퓨터: `library/_trash`로 옮김 / 온라인: 지움).
- **뷰어 아래 도구 막대**: 궤도 / 비행 · 카메라 · 시작 시점 · 표지 저장 · 조작법 · 전체 화면.
- **카메라 모드**(C 키): 화면비와 렌즈(mm)를 고르면 그 프레임만 밝게 보입니다. ← → 로 렌즈 변경, Esc로 나가기.
  센서는 Super 35(가로 24.89 mm) 기준입니다.

## 왜 가벼운가

- PLY(스플랫 하나에 248바이트, 시점에 따라 변하는 색 포함)를 둘러보기용 `.splat`(32바이트)로 바꿉니다. 다운로드·메모리가 약 1/8입니다.
- 큰 스플랫부터 저장해서, 여는 순간 전체 모양이 먼저 보이고 세부가 채워집니다.
- 움직이는 동안에는 절반 해상도로 그리고, 멈추면 선명해집니다.

## 파일

| 파일 | 역할 |
|---|---|
| index.html · library.js · style.css | 라이브러리 화면 |
| viewer.html · viewer.js · viewer.css | 뷰어 + 카메라 모드 |
| convert-worker.js | PLY → .splat 변환 (브라우저 안) |
| api.js · config.js | 라이브러리 API (로컬/온라인 공통), 어느 서버를 쓸지 |
| server.py | 이 컴퓨터의 라이브러리 서버 (`library/` 폴더) |
| worker/ | 온라인 라이브러리: Cloudflare Worker + R2 (`dev.mjs`: 로컬 시험용) |
| convert.py | 같은 변환의 Python판 (예전 방식 업로드용) |
| vendor/ | three.js, GaussianSplats3D (MIT) |
