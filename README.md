# 역방향 찾기 (Reverse Finder)

"아… 이거 뭐였지?" — 이름이 기억 안 나는 것을 **설명만으로** 찾아주는 PWA 웹앱입니다.
설명이 애매하면 **섀넌 엔트로피(정보 이득)가 가장 큰 질문**을 골라 스스로 좁혀 들어가고,
답할 때마다 **베이즈 확률**로 후보를 갱신합니다. 정답을 알려주면 **공유 DB**에 쌓여
다음 사람이 같은 설명으로 바로 찾을 수 있습니다.

- 생성형 AI(LLM) API를 **전혀 쓰지 않습니다.** 순수 로컬 알고리즘입니다.
- 서버 없이 GitHub Pages 같은 정적 호스팅에 그대로 올릴 수 있습니다.
- 오프라인(PWA)에서도 시드 DB로 동작합니다.

---

## 1. 바로 실행

```bash
# 프로젝트 폴더에서
python3 -m http.server 8080
# 브라우저에서 http://localhost:8080
```

정적 파일만 있으므로 어떤 웹 서버든 됩니다. 저장소 루트에 그대로 올리면
`https://idontknow.qd.je/` (CNAME 포함) 또는 GitHub Pages 주소에서 동작합니다.

### 배포 (GitHub Pages)

```bash
git add .
git commit -m "reverse finder pwa"
git remote add origin https://github.com/<user>/<repo>.git
git push -u origin main
# GitHub → Settings → Pages → Branch: main / (root)
```

`CNAME`에 `idontknow.qd.je`가 들어 있어 커스텀 도메인이 그대로 연결됩니다.
도메인 DNS에는 `CNAME → <user>.github.io` 레코드를 두세요.

---

## 2. 지금 들어 있는 데이터: **60,082건**

| 팩 | 내용 | 건수 | 크기 |
|---|---|---:|---:|
| `00` | 생활·음식 (사물/문구/주방/가전/가구/패션/취미/악기/탈것/음식/음료/유튜버/보드게임/신조어) | 10,444 | 2.8MB |
| `07` | 사자성어·속담·관용구 (위키낱말사전) | 2,064 | 0.3MB |
| `08` | 사전 어휘 (명사·동사·형용사·부사 표제어) | 8,305 | 0.9MB |
| `01` | 게임·애니·동물·식물 | 10,396 | 2.8MB |
| `02` | 인물 (가수·배우·코미디언·성우·작가·운동선수·모델·유튜버) | 7,141 | 1.6MB |
| `03` | 영화 | 5,126 | 1.2MB |
| `04` | 드라마·만화·웹툰·책·음악 | 8,075 | 1.9MB |
| `05` | 개념·용어 (물리·화학·수학·생물·천문·심리·철학·경제·언어학) | 6,931 | 1.9MB |
| `06` | 장소 (도시·관광지·산·강·세계유산) | 1,600 | 0.4MB |
| **합계** | | **60,082** | **14MB (gzip 약 4.8MB)** |

- 첫 화면은 `00`만 받아 바로 검색되고, 나머지는 백그라운드로 순차 로드됩니다.
- 모든 항목은 `[제목, 분류, 설명, 별칭[], 속성 비트마스크]` 형태의 경량 JSON입니다.

### 데이터 출처와 라이선스

| 출처 | 내용 | 라이선스 |
|---|---|---|
| 한국어 위키백과 (`ko.wikipedia.org` API) | 사물·음식·인물·작품·동식물·장소·개념의 소개문 | CC BY-SA 4.0 |
| 한국어 위키낱말사전 (`ko.wiktionary.org` API) | 속담·사자성어·관용구·표제어 뜻풀이 | CC BY-SA 4.0 |
| 직접 작성 | 일상 사물 보강 설명, 사자성어 몇 건 | 앱과 동일 |

> 표준국어대사전 OpenAPI는 키 발급이 필요해 쓰지 않았습니다. 대신 위키낱말사전의
> 한국어 표제어(표준어 뜻풀이 계열)를 핵심 어휘 위주로 정제해 넣었습니다.
> 앱 하단에 출처와 라이선스를 표기하고 있으며, 재배포 시에도 동일하게 표기해 주세요.

### 다시 빌드하기

```bash
python3 scripts/00_curated.py      # 일상 사물/브랜드/유튜버 큐레이션 목록
python3 scripts/01_titles.py objects food people games works nature places concepts
python3 scripts/02_extracts.py objects food people games works nature places concepts
python3 scripts/02b_curated.py     # 큐레이션 항목 소개문
python3 scripts/04_idioms.py       # 위키낱말사전 속담·사자성어·관용구
python3 scripts/05_vocab.py        # 위키낱말사전 표제어
python3 scripts/03_build.py        # data/packs/*.json + index.json + stats.json 생성
```

수집 결과는 `data/raw/cache/`에 캐시되어 재실행이 빠릅니다(패키지에는 미포함).

---

## 3. 동작 원리 (AI 없음)

1. **한국어 토큰화** — NFC 정규화, 조사/어미 제거(꽂는거 → 꽂), 복합명사 앞부분 색인
   (붕어 → 붕어빵), 어휘 확장(꽂 → 끼우·넣·삽입), 초성 검색(ㅊㄱㅍ).
2. **BM25 검색** — 제목(×5)·별칭(×5)·설명(×1) 가중 TF, IDF, 길이 정규화.
   여기에 제목/별칭 부분일치·문자 2-gram 유사도·**질의 토큰 커버리지** 보정을 더합니다.
3. **엔트로피 질문** — 후보 40개의 확률분포에서 각 속성(32종)에 대해
   “예/아마도/모름/아니오” 응답 후의 **기대 엔트로피**를 정확히 계산해
   정보 이득이 최대인 질문을 고릅니다. 이득이 0.055bit 미만이면 질문을 멈춥니다.
4. **베이즈 갱신** — 응답 우도행렬로 사후확률을 갱신하고 바닥확률(2%)로 붕괴를 막습니다.
   확신도·1·2위 비율·엔트로피가 기준을 넘으면 정답 카드로 전환합니다.
5. **누적 학습** — “정답 알려주기”로 등록하면 즉시 로컬(IndexedDB) 검색에 반영되고,
   Supabase가 연결돼 있으면 공유 테이블에 저장되어 모든 사용자의 검색에 합쳐집니다.
   질문 응답은 속성 신뢰도 가중치(`attribute_weights`)로 누적됩니다.

---

## 4. 공유 DB (Supabase)

앱에는 공개용 연결 정보가 기본값으로 들어 있습니다.

```
SUPABASE_URL = https://ypmgckrcotfrrvgbjefi.supabase.co
SUPABASE_KEY = sb_publishable_5BkE0qApLc6_Adh4_YU8DA_dc4LcOnd   (Publishable/anon, 공개용)
```

1. Supabase 대시보드 → **SQL Editor** → `schema.sql` 전체를 붙여넣고 실행.
2. 앱을 새로고침하면 상태줄이 **“공유 DB 연결됨”** 으로 바뀝니다.

`schema.sql`에 포함된 것:

- `entries` (학습 항목, `unique(title,category)`), `learning_logs` (질문/정답 피드백),
  `attribute_weights` (질문 신뢰도)
- **RLS**: 익명 사용자는 `entries` 읽기 + 추가만 가능(수정·삭제 불가),
  `learning_logs` 추가만, `attribute_weights`는 읽기만 + `bump_attribute()` RPC로 누적
- **CHECK 제약**: 제목 1~60자, 설명 ≤300자, 별칭 ≤8개, 분류 형식, bits 범위 등
- `pg_trgm` 인덱스, `updated_at` 자동 갱신 트리거, 시드 2건

키를 비우고 저장하면 로컬 모드로만 동작합니다(설정 → Supabase URL/Key).

---

## 5. PWA

- `manifest.webmanifest`: `start_url: "./"`, `scope: "./"` → GitHub Pages 하위 경로와
  커스텀 도메인 루트 양쪽에서 동작. 192/512/maskable 아이콘 포함.
- `sw.js`: 앱 셸 + 핵심 데이터 팩 선캐시, 나머지 팩은 첫 요청 시 캐시.
- Android Chrome: 주소창 메뉴 → “앱 설치”. iOS Safari: 공유 → “홈 화면에 추가”.

---

## 6. 파일 구조

```
index.html                 화면
assets/style.css           다크/오렌지(#F8935F) 미니멀 UI
js/engine.js               검색·엔트로피·베이즈 엔진 (의존성 0)
js/store.js                IndexedDB · 설정 · Supabase REST
js/app.js                  UI 상태·이벤트·학습 흐름
data/index.json            팩 목록·분류·속성 정의
data/packs/*.json          경량 데이터 팩
manifest.webmanifest, sw.js, icons/
schema.sql                 Supabase 스키마 + RLS
scripts/*.py               데이터 수집·정제·빌드 파이프라인
tests/*.mjs                Node(V8) 엔진/앱 테스트
CNAME, .nojekyll           GitHub Pages 커스텀 도메인
```

---

## 7. 테스트

Node(V8)만 있으면 됩니다. 브라우저 없이 실제 60,082건 데이터로 검증합니다.

```bash
node tests/test_engine.mjs   # 검색 품질, 질문 흐름, 학습 반영, 성능
node tests/test_app.mjs      # DOM 스텁으로 부팅·검색·질문·학습 전체 흐름
```

최근 결과(요약):

```
[build] 60,082 entries, ... 100~300ms/1만건 (전체 약 4.6s)
"책 사이에 꽂는거"        → 책갈피 81% (1순위)
"겨울에 붕어 모양으로 구워먹는 빵" → 붕어빵 62%
"등을 긁는 도구"          → 긁개 47%
"부익부 빈익빈"           → 부익부 빈익빈 99.8%
"일석이조" / "동상이몽"   → 각 99.8% / 100%
검색 1회 약 1.4ms, 학습 등록 후 즉시 1순위 반영
```

---

## 8. 알려진 한계

- 아주 일반적인 설명(“비 오는 날 쓰는 물건”)은 후보가 넓게 퍼져 질문이 더 필요합니다.
  질문에 답하다 보면 좁혀지고, 그래도 없으면 직접 등록 흐름으로 이어집니다.
- 인물·작품 데이터는 위키백과 분류·위키데이터 표본이라 모든 유명인/작품을 담지는 못합니다.
- 초성 검색은 제목 일치만 지원합니다(설명 초성 검색은 미지원).
- 데이터가 14MB(비압축)이라 첫 로드 후 백그라운드 로딩에 수 초 걸릴 수 있습니다.
  핵심 팩만으로도 즉시 검색됩니다.
- 괄호 한정어가 붙은 동명 문서(예: `홀 (물건)`)는 제목 가중치를 낮춰 처리합니다.

---

## 9. 라이선스

- 코드: 프로젝트 소유자에게 귀속.
- 데이터: 한국어 위키백과·위키낱말사전 **CC BY-SA 4.0** (출처 표기 필수, 동일조건 변경허락).
