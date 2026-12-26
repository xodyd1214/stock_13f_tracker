# 🚀 Alpha13F - 미국 SEC 공시 & 거시경제 스마트 투자 분석 대시보드

![License](https://img.shields.io/badge/license-MIT-green.svg)
![Python](https://img.shields.io/badge/Python-3.9+-blue.svg)
![Frontend](https://img.shields.io/badge/Frontend-Vanilla%20JS%20%7C%20CSS3-orange.svg)
![Design](https://img.shields.io/badge/Design-Spotify%20Dark%20Theme-1ed760.svg)

> **Alpha13F**는 미국 증권거래위원회(SEC)의 공식 공시 데이터(Form 13F, Form 4, Schedule 13D/13G)와 거시경제(Macro) 핵심 지표를 통합하여, 월가 큰손들의 포트폴리오와 자금 흐름을 한눈에 파악할 수 있는 스마트 투자 분석 플랫폼입니다.

---

## 🌟 주요 핵심 기능

### 1. 📊 Form 13F: 100대 기관 운용사 포트폴리오 분석
- **월가 거인들의 포트폴리오 추적**: 워렌 버핏(버크셔 해서웨이), 브리지워터, 사이언 등 미국 1억 달러 이상 운용 자격을 갖춘 100개 주요 기관의 분기별 포트폴리오를 완벽 분석
- **통합 분석 (Grand Total)**: 100개 운용사의 보유 종목을 하나로 합산하여 시장 전체의 자금 쏠림을 추적
- **비주얼 트리맵 & 섹터 분석**: 산업군별 비중 분포와 매매 액션(신규 매수 NEW, 비중 확대 ADD, 유지 HOLD, 비중 축소 REDUCE)을 직관적인 컬러 트리맵으로 시각화
- **시세 관측시각 확인**: 검증된 종목 식별자에 한해 Yahoo Finance USD 시세를 표시합니다. 24시간을 넘거나 시각·통화가 미확인인 시세는 과거 관측값으로 분리합니다. 주식분할 등 자본변동 조정을 검증하기 전에는 분기말 대비 등락률과 할인 순위를 표시하지 않습니다.
- **스마트 파워 테이블**: 멀티 필터링(신규/추가매수, 할인종목, 5%+ 집중투자), 실시간 검색, 동적 컬럼 설정 및 CSV 내보내기 지원
- **종목 상세 분석 모달**: 분기별 비중 변천 히스토리 및 해당 종목을 보유한 운용사 명단·비중 대조

### 2. Form 4 내부자 거래

- 임원과 이사의 직접 매수는 미국 상장사 전체를 대상으로 최근 30일의 SEC 공시를 확인합니다.
- 전체 보기에는 주요 104개사 비파생 증권의 매도·행사와 정정 공시도 포함됩니다. 거래 수량과 신고 단가는 원문에 기재된 값만 사용합니다.

### 3. Schedule 13D와 Schedule 13G 대량 지분 공시

- 12개 투자자 그룹의 실제 신고자, 대상 회사, 지분율 및 정정 여부를 표시합니다.

### 4. 🧭 Macro Compass: 거시경제 & FOMC 캘린더
- **핵심 4대 지표 요약**: 연준 기준금리(Fed Funds Target / EFFR / SOFR), 미국 CPI 소비자물가(YoY), 실업률, 10Y-3M 장단기 금리차
- **정책 기준선(Benchmark) 팩트 대조**: 물가 목표(2.0%), 공식 중립금리(2.90%), 침체 역전선(0.00%p)과 실시간 수치를 1:1 대조
- **금리 시계열 차트 & 스프레드 궤적**: 미국 국채 만기별(3M/5Y/10Y) 시계열 라인 차트와 뉴욕 연준 기준 경기침체 선행 신호 궤적 제공
- **주요 발표 일정 캘린더**: FOMC 회의, CPI, 고용지표(NFP) 등 주요 이벤트 D-Day 카운트다운

### 5. 🎨 Spotify-Inspired 다크 테마 & 개인화
- **Content-First Darkness**: 깊이감 있는 차콜 다크 서페이스(`rgb(18, 18, 18)`)와 Spotify Green(`rgb(30, 215, 96)`) 악센트로 데이터 가독성 극대화
- **개인화 기능**: Firebase Auth 기반 구글 로그인 지원, 관심 운용사 및 관심 기업 즐겨찾기 묶어보기

---

## 🛠️ 기술 스택

| 영역 | 기술 / 라이브러리 |
| :--- | :--- |
| **Frontend** | Vanilla JavaScript (ES6+), HTML5, CSS3, SVG Charts |
| **Backend** | Python 3, Built-in `http.server`, Multi-threading Sync Controller |
| **Data Scraping** | Python (`requests`, `urllib`, `xml.etree.ElementTree`) |
| **Data Sources** | SEC EDGAR API, Yahoo Finance API, FRED / BLS 거시경제 데이터 |
| **Auth & Cloud** | Google Firebase Authentication, Firestore |

---

## 📁 프로젝트 구조

```plaintext
stock_13f_tracker/
├── index.html                   # 메인 대시보드 인터페이스
├── app.js                       # 프론트엔드 핵심 로직 및 인터랙션 컨트롤러
├── style.css                    # Spotify 스타일 다크 테마 CSS
├── server.py                    # 로컬 웹 서버 및 데이터 온디맨드 API 컨트롤러
│
├── collector_1year.py           # SEC 13F 기관 포트폴리오 데이터 수집기
├── sec_insider_collector.py     # SEC Form 4 내부자 거래 데이터 수집기
├── sec_13d_collector.py         # SEC Schedule 13D/13G 대량 보유 데이터 수집기
├── macro_collector.py           # 거시경제 지표 및 FOMC 캘린더 수집기
├── price_fetcher.py             # 야후 파이낸스 실시간 시세 연동기
│
├── gurus_100.json               # 100대 운용사 메타데이터 정의
├── ticker_map.json              # 상장 기업 티커 매핑 데이터
├── latest_13f_holdings.json     # 최신 13F 포트폴리오 데이터셋
├── latest_form4_insiders.json   # 최신 Form 4 내부자 거래 데이터셋
├── latest_13d_filings.json      # 최신 13D/13G 공시 데이터셋
└── latest_macro_indicators.json # 최신 거시경제 지표 데이터셋
```

---

## 💻 로컬 개발 및 실행 방법

### 1. 저장소 복제 (Clone)
```bash
git clone https://github.com/xodyd1214/stock_13f_tracker.git
cd stock_13f_tracker
```

### 2. Python 가상환경 생성 및 패키지 설치
```bash
# 가상환경 생성
python3 -m venv .venv

# 가상환경 활성화 (macOS / Linux)
source .venv/bin/activate

# 가상환경 활성화 (Windows)
# .venv\Scripts\activate

# 필요 패키지 설치
pip install requests
```

### 3. 로컬 서버 실행
```bash
python3 server.py
```
서버 실행 후 브라우저에서 **`http://localhost:8080`**으로 접속합니다.

### 4. 자동 수집과 갱신 확인

`.github/workflows/auto_sync.yml`은 한국 시간 오전 6시에 전체 수집을 실행하고 오후 3시 30분에 Form 13F와 Form 4를 다시 확인합니다. 미국 거래일과 SEC 색인 공개일을 구분합니다. 휴장일·조기 폐장 규칙은 [NYSE 달력](https://www.nyse.com/markets/hours-calendars)을 참고합니다.

- Form 4 직접 매수는 미국 상장사 최근 30일을 조사합니다. 전체 거래는 주요 기업 비파생 거래표와 최근 직접 매수를 합치며, 2026년 11월 3일 이전은 일부 이력만 남아 있습니다.
- Form 4 색인은 SEC 신고일 기준으로 점검합니다. 정기 휴일과 확인된 임시 휴무일을 제외하고도 빈 날짜가 있으면 자동 작업이 [SEC 공지](https://www.sec.gov/submit-filings/edgar-news-announcements)를 조회합니다. 제목에서 EDGAR 종일 휴무 날짜를 확인한 경우에만 해당 날짜를 제외합니다. 공지를 읽지 못하면 누락 경고를 유지합니다. 오프라인 점검은 저장소에 기록된 휴무일만 적용합니다.
- Schedule 13D와 13G는 추적 그룹의 실제 신고자와 대상 회사를 구분하고, SEC 분기 색인과 제출 목록을 대조합니다.
- 하원 스캔은 원문 해시와 대조한 판독 내역을 우선합니다. 자동 판독분은 부분 판독으로 남깁니다. 원문에 없는 수량은 채우지 않습니다.
- 경제 일정은 FRED와 BLS의 발표일을 사용합니다. 새 연도 자료를 재확인할 수 없을 때는 이전에 검증한 일정을 출처와 함께 표시합니다.

수집 결과와 별도로 `python3 data_health.py`가 기존 자료와 마지막 성공 시각을 읽어 누락, 지연, 분기별 보관 건수 감소를 검사합니다. 로컬 검사만으로는 갱신 시각을 바꾸지 않습니다. 자동 작업은 각 단계 결과를 `COLLECTOR_RESULTS`에 전달하고 `--publish`로 `data_health.json`을 갱신합니다. 실패한 단계의 성공 시각은 유지됩니다. 웹 화면은 점검이 40시간 이상 지연되면 별도 표시합니다.

---

## 📜 라이선스
This project is open-sourced under the MIT License.



## 데이터 안전성 및 검증 범위

- 공시 평가단가는 SEC 공시 평가액을 주식 수로 나눈 값이며 실제 매입단가가 아닙니다. 현재 수집 경로에 검증된 자본변동 이력이 없으므로, 주식분할·역분할·합병 등을 조정한 가격 비교는 지원하지 않습니다. 해당 비율, 하락 종목 필터 결과와 추천은 보류합니다.
- 미국 거래일의 종가 관측값은 다음 정규장 마감까지 기준 시각과 함께 표시합니다. 장중 시세에는 휴장일 연장을 적용하지 않습니다.
- 시세와 PER·RSI는 일시적인 조회 오류나 검증 실패 시 해당 단계만 1초, 2초, 4초 간격으로 최대 세 번 재시도합니다. 일봉 재조회 시 미국 동부 시간으로 마지막 마감일을 지정합니다. 장 마감 전 60초 이내의 마지막 체결도 해당 거래일의 미조정 일봉 종가와 센트 단위로 일치할 때만 종가로 인정합니다. 실제 체결 시각은 유지합니다. RSI 계산에는 조정 종가를 사용합니다.
- 관심 기업 지표는 정기 시세 대상 58종목과 AVGO, WMT를 포함해 60종목을 자동 갱신합니다. 사용자가 요청한 추가 종목도 함께 처리합니다. ETF 검색용 `metric_etfs.json`은 [SEC 펀드 목록](https://www.sec.gov/files/company_tickers_mf.json), [거래소 목록](https://www.sec.gov/files/company_tickers_exchange.json), [BAI 등록 자료](https://www.sec.gov/Archives/edgar/data/1419828/000119312526497053/gs-20261214.htm)의 식별자를 사용합니다. 같은 등록 법인에 속하는 ETF는 티커별로 저장합니다.
- PER은 최신 10-K·10-Q 및 수정 공시의 보고 기간과 제출일, 접수 번호를 희석 EPS 자료와 대조합니다. 종가일 기준 보고 기간 말일부터 155일이 지났거나 지표 점검 후 40시간이 넘으면 PER을 숨깁니다. 음수 EPS는 적자, 0은 EPS 0, ETF는 ETF로 구분합니다. ETF와 실적 미확인 종목도 RSI를 계산합니다.
- 종가 대조에 실패하면 이전에 확인한 종가와 RSI를 유지합니다. SEC 조회에 실패하면 검증한 새 종가와 RSI까지 반영합니다. 두 경우 모두 PER을 숨기고 자동 점검에 실패를 보고합니다.
- 새 응답의 수집 시각이 최근이어도 시장 관측시각이 더 오래되면 기존 시세를 덮어쓰지 않습니다. 동일 관측시각의 상충 가격 및 미래 시각은 거부합니다. 기존 캐시에 잘못된 미래 시각이 있으면 정상 시세로 복구할 수 있습니다.
- 기관 공동 보유와 평가액 순위는 매수 합의 또는 이번 분기 매수 증가를 뜻하지 않습니다. 미분류 섹터는 Other로 남깁니다.
- 13F 일정은 분기말 이후 45일, 주말 및 해당 기간에 겹치는 Presidents Day를 보정하고 일반 EDGAR 마감인 미 동부시간 오후 5:30을 사용합니다. 특별 SEC 휴무, 기밀 취급 또는 지연 제출을 예측하지 않습니다. [SEC Form 13F FAQ](https://www.sec.gov/rules-regulations/staff-guidance/frequently-asked-questions-about-form-13f), [SEC filing-date guidance](https://www.sec.gov/submit-filings/filer-support-resources/how-do-i-guides/determine-status-my-filing).

오프라인 회귀 검사: `python3 -m unittest discover -s tests -v`, `node --test tests/frontend.test.cjs`, `node --check app.js`.
