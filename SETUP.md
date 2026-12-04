# 온라인으로 올리기 (GitHub Pages + Cloudflare R2)

```
[브라우저] ──화면(HTML·JS)──▶ GitHub Pages        https://<계정>.github.io/previz/
    │
    └──장면 목록·파일────▶ Cloudflare Worker ──▶ R2 저장소 (scene/ 아래 LOD 파일들 · thumb.jpg · meta.json)
                           https://previz-api.<계정>.workers.dev
```

- **누구나 볼 수 있고, 올리기·이름 바꾸기·삭제는 업로드 키를 아는 사람만** 할 수 있습니다.
- PLY는 올리는 사람의 브라우저에서 슈퍼스플랫과 같은 LOD·SOG 형식(약 1/10, 파일 수백 개)으로 바뀐 뒤 그것만 R2에 올라갑니다. 원본 PLY는 내 컴퓨터에 남습니다.
- 비용: R2는 저장 10 GB까지 무료(그 뒤 GB당 월 약 0.015달러), 내려받는 트래픽은 무료. Worker는 하루 10만 요청까지 무료.
  강남 합성본 같은 큰 장면이 약 200 MB라 무료 범위에 40개 남짓 들어갑니다.

## 1. Cloudflare: 저장소(R2) 만들기
1. https://dash.cloudflare.com 에 가입·로그인
2. 왼쪽 **R2 Object Storage** → 처음이면 사용 신청(무료 범위라도 결제 수단 등록을 요구합니다)
3. **Create bucket** → 이름 `previz-scenes` → 만들기

## 2. Cloudflare: Worker 만들기
1. 왼쪽 **Workers & Pages** → **Create** → **Worker** → 이름 `previz-api` → Deploy
2. **Edit code** → 기본 코드를 모두 지우고 이 저장소의 `worker/worker.js` 내용을 붙여 넣기 → **Deploy**
3. Worker의 **Settings → Bindings → Add → R2 bucket**: 변수 이름 `BUCKET`, 버킷 `previz-scenes`
4. **Settings → Variables and Secrets → Add**: 종류 **Secret**, 이름 `UPLOAD_KEY`, 값은 직접 정한 긴 비밀 문구
   (이 값이 업로드 키입니다. 다른 곳에 쓰는 비밀번호는 쓰지 마세요.)
5. Worker 주소(`https://previz-api.<계정>.workers.dev`)를 복사해 둡니다.
   브라우저에서 `<주소>/api/info` 를 열어 `{"backend":"cloud","write":false}` 가 보이면 성공.

(명령줄을 쓰고 싶으면 `worker/` 폴더에서 `npx wrangler deploy`, `npx wrangler secret put UPLOAD_KEY`)

### worker.js를 고친 뒤에는
Cloudflare에서 Worker → **Edit code** → 전체를 새 `worker/worker.js` 내용으로 바꿔 붙여 넣기 → **Deploy**.
(LOD 형식으로 바꾼 버전부터는 새 worker.js가 꼭 필요합니다.)

## 3. 화면이 Worker를 보게 하기
`config.js`의 한 줄을 Worker 주소로 바꿉니다.
```js
export const API_BASE_DEFAULT = 'https://previz-api.<계정>.workers.dev';
```
(로컬 `server.py`로 쓸 때는 `''` 그대로. 바꾸지 않고 시험하려면 페이지 주소 끝에 `?api=<Worker 주소>`)

## 4. GitHub Pages
1. GitHub에서 새 저장소 `previz` 만들기 (무료 계정의 Pages는 **공개 저장소**여야 합니다. 코드에는 비밀이 없습니다: 업로드 키는 Cloudflare에만 있음)
2. 이 폴더를 올리기
   ```
   git remote add origin https://github.com/<계정>/previz.git
   git push -u origin main
   ```
3. 저장소 **Settings → Pages → Source: Deploy from a branch → main / (root)** → Save
4. 1분쯤 뒤 `https://<계정>.github.io/previz/` 에서 열립니다.

## 5. 처음 올리기
라이브러리 오른쪽 위 **업로드 키 입력** → 2-4에서 정한 키 → **PLY 올리기**.
키는 그 브라우저에만 저장되고, **업로드 키 지우기**로 지울 수 있습니다.

## 로컬에서 미리 시험
```
node worker/dev.mjs                 # Worker + 가짜 R2(폴더), 업로드 키 test
python server.py                    # 화면
```
`http://localhost:8090/?api=http://localhost:8787` 을 열면 온라인과 같은 방식으로 동작합니다.
