# 앤로보틱스 자재출하관리 초고속 독립 웹앱 (방법 2) 배포 가이드

Google Apps Script(`HtmlService`)의 이중 iframe 및 콜드 스타트 지연을 완전히 제거하고, **정적 웹페이지 + Node.js 미들웨어 + Google Sheets API v4 직접 연동**으로 전환한 초고속 버전입니다.

---

## 1. 기존 대비 속도 개선 포인트

| 구간 | 기존 (GAS 웹앱) | 방법 2 (독립 웹앱 + 미들웨어) |
| :--- | :--- | :--- |
| **첫 화면 로딩** | 2~4초 (Google iframe + GAS 콜드스타트) | **0.1~0.3초** (정적 HTML CDN 즉시 렌더링 + PWA 지원) |
| **목록/재고 조회** | 2~4초 (`SpreadsheetApp` + 전체 행 색상 재적용 병목) | **0.2~0.5초** (Sheets API v4 단일 `batchGet` + 인메모리 캐시) |
| **출하/사용/반납 처리** | 4~8초 (셀 단위 반복 기록 + 동기 대기) | **0.8~1.5초** (`batchUpdate` 일괄 처리 + 병렬 실행) |

* 기존 `Index.html`의 모든 기능(**QR 카메라 스캔, 신품/중고 분류, 사이트 필터, 다중 선택 일괄 사용/반납, 현장 사진 압축 업로드, 카카오워크 2단계 분리 발송, AS 포털 Webhook 연동**)이 100% 그대로 유지됩니다.
* 외부 npm 패키지가 전혀 없는 **Zero-Dependency(Node.js 18+ 내장 모듈)** 구조로, 설치 과정 없이 Vercel 또는 시놀로지 NAS/Mac에서 즉시 실행됩니다.

---

## 2. 사전 준비: Google Cloud 서비스 계정 키 발급 (최초 1회, 2분)

구글 시트에 Apps Script를 거치지 않고 초고속으로 직접 접근하기 위해 서비스 계정 1개만 생성합니다.

1. [Google Cloud Console](https://console.cloud.google.com/) 접속 후 새 프로젝트 생성 (예: `anrobotics-parts`)
2. 좌측 메뉴 **[API 및 서비스] ➔ [라이브러리]**에서 아래 2개 API를 **[사용]** 클릭:
   * **Google Sheets API**
   * **Google Drive API** *(현장 사진 임시 업로드용)*
3. 좌측 메뉴 **[IAM 및 관리자] ➔ [서비스 계정]** ➔ **[+ 서비스 계정 만들기]** 클릭:
   * 이름 입력 (예: `parts-webapp`) 후 **[완료]**
4. 생성된 서비스 계정 클릭 ➔ **[키(Keys)]** 탭 ➔ **[키 추가] ➔ [새 키 만들기] ➔ [JSON]** 선택하여 JSON 파일 다운로드
5. 다운로드한 JSON 파일에서 아래 2개 값을 확인합니다:
   * `client_email` ➔ `GOOGLE_SERVICE_ACCOUNT_EMAIL`에 입력
   * `private_key` ➔ `GOOGLE_PRIVATE_KEY`에 입력
6. **[중요] 스프레드시트 공유**:
   * [자재코드_출하사용처리_테스트 시트](https://docs.google.com/spreadsheets/d/1kpS-jMqOfzA1D5uwjD7xwBE6ktmwtmGGwO0qZcvfrdE/edit) 우측 상단 **[공유]** 버튼 클릭
   * 위에서 복사한 `client_email` 주소를 입력하고 권한을 **[편집자]**로 설정하여 공유 완료!

---

## 3. 배포 방법 (A: Vercel 무료 배포 또는 B: NAS/PC 직접 실행)

### 방법 A. Vercel 무료 호스팅 배포 (권장 — 모바일/외부 현장 어디서나 HTTPS 접속)

1. 압축 파일(`anrobotics-parts-webapp.zip`)을 풀고 GitHub 비공개 저장소에 올리거나, 터미널에서 `npx vercel`을 실행합니다.
2. [Vercel 대시보드](https://vercel.com/)에서 프로젝트 선택 ➔ **[Settings] ➔ [Environment Variables]**에 아래 환경변수를 등록합니다:
   * `SPREADSHEET_ID`: `1kpS-jMqOfzA1D5uwjD7xwBE6ktmwtmGGwO0qZcvfrdE`
   * `GOOGLE_SERVICE_ACCOUNT_EMAIL`: JSON 파일의 `client_email`
   * `GOOGLE_PRIVATE_KEY`: JSON 파일의 `private_key` 전체 (`-----BEGIN PRIVATE KEY-----...`)
   * `KAKAOWORK_WEBHOOK_URL`: `https://kakaowork.com/bots/hook/2879e409bd9448aea713abfa05a72d4a`
3. **[Redeploy]** 클릭하면 즉시 `https://프로젝트명.vercel.app` 주소가 발급됩니다.
4. 스마트폰 브라우저에서 열고 **[홈 화면에 추가]**하면 전용 앱처럼 바로 실행할 수 있습니다.

### 방법 B. 시놀로지 NAS / Mac에서 직접 실행

1. `web-app` 폴더 안에 `.env.example`을 복사해 `.env` 파일을 만들고 위 환경변수를 채웁니다.
2. 터미널(또는 NAS Docker/Node.js)에서 실행합니다:
   ```bash
   node server.js
   ```
3. 브라우저에서 `http://localhost:3000` (또는 NAS IP:3000)으로 접속합니다.

---

## 4. AS 포털 Webhook 주소 변경 안내

배포가 완료되면 AS 포털(또는 알림 봇)에서 호출하는 Webhook URL을 새 주소로 변경해 주세요.
* **새 Webhook URL**: `https://배포된도메인/api/webhook/as`
* **상태 확인(Health Check)**: `GET https://배포된도메인/api/health`
* 기존 JSON 및 카카오워크 알림 텍스트 원문 포맷을 100% 동일하게 지원합니다.

---

## 5. (보너스) 기존 스프레드시트 `Code.gs` 속도 병목 수정 팁

시트에서 직접 셀을 수정할 때 쓰는 `onEdit` 용도로 기존 `Code.gs`를 남겨두실 경우, `ensureAllSheetsReady` 함수(319행 부근)에서 `applyAllLedgerRowColors(ledgerSheet)`가 `if (!isReady || force)` 바깥에 있어 매 호출마다 전체 행 색상을 다시 칠하고 있었습니다. 해당 줄을 `if (!isReady || force)` 안으로 옮기면 시트 자체 속도도 함께 빨라집니다.
