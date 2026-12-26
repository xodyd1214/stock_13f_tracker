function safeSecUrl(value) {
  try {
    const url = new URL(String(value));
    return url.protocol === 'https:' && ['www.sec.gov', 'sec.gov'].includes(url.hostname) && !url.username && !url.password && !url.port ? url.href : '#';
  } catch (_) { return '#'; }
}

function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, char => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[char]));
}

/**
 * ==============================================================================
 * Alpha13F - 100대 운용사 포트폴리오 인텔리전스 (프론트엔드 분석 엔진)
 * ==============================================================================
 */

let GURU_DATABASE = {};
let RAW_HOLDINGS = [];
let SEC_DISPLAY = null;
let archived13FDisplay = null;
let form13FQuarterCatalog = null;
let secDisplayLoad = null;
let SEC_DISPLAY_ROWS = new WeakSet();
let LIVE_PRICES = {};
let ACTIVE_STOCK_ITEM = null;
let ACTIVE_STOCK_GURU_KEY = null;

// Firebase 설정 & 클라우드 동기화 엔진
const firebaseConfig = {
  apiKey: "AIzaSyBCxnvGWZBXtJKwvsaSs2P2xCOVa82tXvg",
  authDomain: "alpha13f-e9be4.firebaseapp.com",
  projectId: "alpha13f-e9be4",
  storageBucket: "alpha13f-e9be4.firebasestorage.app",
  messagingSenderId: "940351126278",
  appId: "1:940351126278:web:e2ec48dd2138c854023c87",
  measurementId: "G-XCGQPV83D8"
};

let CURRENT_USER = null;
let db = null;
let auth = null;

function initFirebase() {
  try {
    if (window.firebase) {
      firebase.initializeApp(firebaseConfig);
      auth = firebase.auth();
      db = firebase.firestore();

      auth.onAuthStateChanged((user) => {
        const changed = CURRENT_USER?.uid !== user?.uid;
        CURRENT_USER = user;
        if (changed) resetWatchlistAccount();
        updateAuthUI(user);
        if (user) {
          setupCloudFavoritesListener(user.uid);
        } else if (unsubscribeFavsListener) {
          unsubscribeFavsListener();
          unsubscribeFavsListener = null;
        }
      });
    }
  } catch (e) {
    console.error("Firebase 초기화 에러:", e);
  }
}

function updateAuthUI(user) {
  const btnLogin = document.getElementById("btnGoogleLogin");
  const userProfile = document.getElementById("userProfile");
  const userAvatar = document.getElementById("userAvatar");
  const userName = document.getElementById("userName");
  const btnCustomGroup = document.getElementById("btnCustomGroup");
  const navCustomGroup = document.querySelector('.nav-item[data-tab="custom-group"]');

  if (user) {
    if (btnLogin) btnLogin.style.display = "none";
    if (userProfile) userProfile.style.display = "flex";
    if (userAvatar) userAvatar.src = user.photoURL || "https://www.gstatic.com/images/branding/product/1x/avatar_square_blue_512dp.png";
    if (userName) userName.innerText = user.displayName || user.email.split("@")[0];
    if (btnCustomGroup) btnCustomGroup.style.display = "block";
    if (navCustomGroup) navCustomGroup.style.display = "flex";
  } else {
    if (btnLogin) btnLogin.style.display = "inline-flex";
    if (userProfile) userProfile.style.display = "none";
    if (btnCustomGroup) btnCustomGroup.style.display = "none";
    if (navCustomGroup) navCustomGroup.style.display = "none";

    if (state.currentGuruKey === "__CUSTOM_GROUP__") {
      selectGuru("__GRAND_TOTAL__");
    }
    if (state.activeCategory === "FAV") {
      state.activeCategory = "ALL";
    }
  }

  renderCategoryTabs();
  renderGuruSidebar();
}

async function loginWithGoogle() {
  if (!auth) return;
  const provider = new firebase.auth.GoogleAuthProvider();
  try {
    await auth.signInWithPopup(provider);
  } catch (err) {
    console.warn("Popup 로그인 실패, redirect 시도:", err);
    try {
      await auth.signInWithRedirect(provider);
    } catch (e) {
      alert("구글 로그인 중 오류가 발생했습니다: " + e.message);
    }
  }
}

async function logout() {
  if (!auth) return;
  await auth.signOut();
}

let unsubscribeFavsListener = null;

function setupCloudFavoritesListener(uid) {
  if (!db || !uid) return;
  if (unsubscribeFavsListener) {
    unsubscribeFavsListener();
  }

  const docRef = db.collection("users").doc(uid);
  let importStarted = false;
  unsubscribeFavsListener = docRef.onSnapshot({ includeMetadataChanges: true }, (doc) => {
    if (CURRENT_USER?.uid !== uid || doc.metadata.fromCache || doc.metadata.hasPendingWrites) return;
    const data = doc.data();
    updateWatchlist(data?.watchCompanies);
    if (!importStarted) {
      importStarted = true;
      importForm4Favorites(uid, docRef, data?.form4ImportedIssuers);
    }
    if (Array.isArray(data?.favorites)) {
      saveFavorites(data.favorites);
    } else {
      const defaults = ["Warren Buffett", "Bill Ackman", "Ray Dalio", "Michael Burry", "Stanley Druckenmiller"];
      const initialFavs = getFavorites(defaults);
      docRef.set({
        favorites: initialFavs,
        updatedAt: firebase.firestore.FieldValue.serverTimestamp()
      }, { merge: true }).catch(error => console.warn("클라우드 저장 실패:", error));
      saveFavorites(initialFavs);
    }
    renderCategoryTabs();
    renderGuruSidebar();
    if (state.currentGuruKey === "__CUSTOM_GROUP__") selectGuru("__CUSTOM_GROUP__");
  }, (err) => {
    if (CURRENT_USER?.uid === uid) {
      watchlist.ready = false;
      watchlist.status = "저장된 관심 기업을 불러오지 못했습니다.";
      renderCompanyPreferences();
    }
    console.warn("Firestore 실시간 리스너 에러:", err);
  });
}

async function syncFavoritesToCloud(favs) {
  if (!db || !CURRENT_USER) return;
  try {
    await db.collection("users").doc(CURRENT_USER.uid).set({
      favorites: favs,
      updatedAt: firebase.firestore.FieldValue.serverTimestamp()
    }, { merge: true });
  } catch (e) {
    console.warn("클라우드 저장 실패:", e);
  }
}

function getFavorites(fallback = []) {
  if (!CURRENT_USER) return [];
  try {
    const saved = JSON.parse(localStorage.getItem(`alpha13f_favs_${CURRENT_USER.uid}`));
    return Array.isArray(saved) ? saved : fallback;
  } catch (e) {
    return fallback;
  }
}

function saveFavorites(favs) {
  if (!CURRENT_USER) return;
  try {
    localStorage.setItem(`alpha13f_favs_${CURRENT_USER.uid}`, JSON.stringify(favs));
  } catch (e) {}
}

function toggleFavorite(guruKey) {
  if (!CURRENT_USER) {
    alert("즐겨찾기 기능은 구글 로그인 후 이용하실 수 있습니다.");
    loginWithGoogle();
    return;
  }
  let favs = getFavorites();
  if (favs.includes(guruKey)) {
    favs = favs.filter(k => k !== guruKey);
  } else {
    favs.push(guruKey);
  }
  saveFavorites(favs);
  syncFavoritesToCloud(favs);
  renderCategoryTabs();
  renderGuruSidebar();
}

// 주요 120대 미국 기업 및 ETF 공식 티커 전수 매핑 사전
// Compatibility copy for loading older deployments; never used as identity evidence.
const TICKER_MAP = {};

// 120대 주요 종목 공식 GICS 섹터 매핑 사전 (기능 3)
const SECTOR_MAP = {
  // 정보기술 (Technology)
  "AAPL": "Technology", "MSFT": "Technology", "NVDA": "Technology", "AVGO": "Technology",
  "AMD": "Technology", "QCOM": "Technology", "TXN": "Technology", "CRM": "Technology",
  "ADBE": "Technology", "INTC": "Technology", "ORCL": "Technology", "NOW": "Technology",
  "SNOW": "Technology", "PLTR": "Technology", "PANW": "Technology", "CRWD": "Technology",
  "ANET": "Technology", "MRVL": "Technology", "SNPS": "Technology", "CDNS": "Technology",
  "ADI": "Technology", "KLAC": "Technology", "MCHP": "Technology", "ON": "Technology",
  "MPWR": "Technology", "AMAT": "Technology", "LRCX": "Technology", "APP": "Technology",
  "NET": "Technology", "SMCI": "Technology", "MU": "Technology", "ASML": "Technology",
  "CSCO": "Technology", "INTU": "Technology", "VRSN": "Technology", "SHOP": "Technology",
  // 통신 / 미디어 (Communication)
  "GOOGL": "Communication", "GOOG": "Communication", "META": "Communication", "NFLX": "Communication",
  "DIS": "Communication", "SPOT": "Communication", "CHTR": "Communication", "CMCSA": "Communication",
  "RBLX": "Communication", "DUOL": "Communication",
  // 임의소비재 (Consumer Discretionary)
  "AMZN": "Consumer Discretionary", "TSLA": "Consumer Discretionary", "BKNG": "Consumer Discretionary",
  "ABNB": "Consumer Discretionary", "MELI": "Consumer Discretionary", "SE": "Consumer Discretionary",
  "DKNG": "Consumer Discretionary", "DASH": "Consumer Discretionary", "MODG": "Consumer Discretionary",
  // 필수소비재 (Consumer Staples)
  "KO": "Consumer Staples", "PEP": "Consumer Staples", "PG": "Consumer Staples", "WMT": "Consumer Staples",
  "COST": "Consumer Staples", "KHC": "Consumer Staples",
  // 금융 (Financials)
  "JPM": "Financials", "BAC": "Financials", "WFC": "Financials", "GS": "Financials",
  "AXP": "Financials", "V": "Financials", "MA": "Financials", "SPGI": "Financials",
  "MCO": "Financials", "CB": "Financials", "PYPL": "Financials", "XYZ": "Financials",
  "COIN": "Financials", "HOOD": "Financials", "NU": "Financials", "STT": "Financials",
  "BRK.A": "Financials", "BRK.B": "Financials",
  // 헬스케어 (Healthcare)
  "LLY": "Healthcare", "JNJ": "Healthcare", "UNH": "Healthcare", "NVO": "Healthcare",
  "ISRG": "Healthcare",
  // 에너지 (Energy)
  "CVX": "Energy", "XOM": "Energy", "OXY": "Energy",
  // 산업재 (Industrials)
  "GE": "Industrials", "GEV": "Industrials", "WDC": "Industrials", "STX": "Industrials",
  "UBER": "Industrials", "CSGP": "Industrials",
  // ETF / 지수
  "SPY": "ETF / Index", "IVV": "ETF / Index", "QQQ": "ETF / Index", "IWM": "ETF / Index",
  "GLD": "ETF / Index", "SLV": "ETF / Index", "DIA": "ETF / Index", "EEM": "ETF / Index",
  "IEFA": "ETF / Index", "VOO": "ETF / Index", "VTI": "ETF / Index", "IBIT": "ETF / Index",
  "XLK": "ETF / Index", "XLF": "ETF / Index", "XLE": "ETF / Index", "XLY": "ETF / Index",
  "XLV": "ETF / Index", "AGG": "ETF / Index", "IJR": "ETF / Index", "IJH": "ETF / Index",
  "IWF": "ETF / Index", "EFA": "ETF / Index"
};

const SECTOR_COLORS = {
  "Technology": "#3b82f6", // Blue
  "Communication": "#a855f7", // Purple
  "Financials": "#10b981", // Green
  "Consumer Discretionary": "#f59e0b", // Amber
  "Consumer Staples": "#eab308", // Yellow
  "Healthcare": "#ec4899", // Pink
  "Energy": "#ef4444", // Red
  "Industrials": "#8b5cf6", // Violet
  "ETF / Index": "#06b6d4", // Cyan
  "Other": "#6b7280" // Gray
};

function getMappedSector(ticker, defaultSector) {
  const symbol = canonicalTicker(ticker);
  if (SECTOR_MAP[symbol]) return SECTOR_MAP[symbol];
  if (defaultSector && defaultSector !== "Other" && defaultSector !== "General") return defaultSector;
  return "Other";
}

const TICKER_LOOKUP_CACHE = {};
let MARKET_SYMBOLS = null;

function canonicalTicker(ticker) {
  const symbol = String(ticker || '').toUpperCase().trim();
  return (MARKET_SYMBOLS && MARKET_SYMBOLS.aliases[symbol]) || symbol;
}

function quoteStatus(info, now = Date.now()) {
  if (!info || !hasPrice(info.price)) return 'unavailable';
  if (!Number.isFinite(info.marketTime) || info.marketTime <= 0) return 'undated';
  const age = now / 1000 - info.marketTime;
  if (age < -300) return 'invalid-time';
  // Only verified closes carry the next regular session's expiry.
  const horizon = info.validUntil - info.marketTime;
  const closing = Number.isFinite(info.validUntil) && horizon > 0 && horizon <= 5 * 86400;
  if (info.stale === true || (closing ? now / 1000 >= info.validUntil : age > 86400)) return 'stale';
  return 'fresh';
}

function quoteFields(ticker, info) {
  const symbol = canonicalTicker(ticker);
  const inactive = MARKET_SYMBOLS && MARKET_SYMBOLS.inactive[symbol];
  const status = quoteStatus(info);
  const available = MARKET_SYMBOLS && !inactive && !/^(CUSIP:|UNMAPPED:)/.test(symbol) && status === 'fresh' && info.currency === 'USD';
  let asOf = available ? quoteFreshness(info) : '유효한 최근 시세 없음';
  if (inactive) {
    asOf = `상장폐지 (${inactive.effectiveDate}) · 현재 시세 없음`;
  } else if (!MARKET_SYMBOLS) {
    asOf = '거래 상태 확인 불가 · 현재 시세 없음';
  } else if (status === 'fresh' && info.currency !== 'USD') {
    asOf = 'USD 시세 확인 불가 · 현재 시세 없음';
  }
  if (!available && info && hasPrice(info.price)) {
    const observed = info.currency === 'USD' ? priceLabel(info.price) : `${info.price.toFixed(2)} ${info.currency || '통화 미확인'}`;
    asOf += ` · 마지막 관측 ${observed} · ${quoteFreshness(info)}`;
  }
  return {
    curPrice: available ? info.price : null,
    priceChangePct: available && Number.isFinite(info.changePct) ? info.changePct : null,
    quoteAsOf: asOf,
    quoteMarketTime: info && info.marketTime,
    quoteCurrency: info && info.currency,
    quoteStatus: available ? 'fresh' : status === 'fresh' ? 'unavailable' : status
  };
}

function mergeObservedPrices(data) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return;
  for (const [rawSymbol, info] of Object.entries(data)) {
    const symbol = canonicalTicker(rawSymbol);
    // Do not revive an obsolete alias cache as the current security's quote.
    if (symbol !== rawSymbol || !info || !hasPrice(info.price)) continue;
    const previous = LIVE_PRICES[symbol];
    const observed = info.marketTime;
    const previousTime = previous && previous.marketTime;
    const validTime = Number.isFinite(observed) && observed > 0 && observed <= Date.now() / 1000 + 300;
    if (Number.isFinite(previousTime) && previousTime > 0 && previousTime <= Date.now() / 1000 + 300) {
      if (!validTime || observed < previousTime) continue;
      // Same observation time with conflicting values is not a newer observation.
      if (observed === previousTime && (info.price !== previous.price || info.currency !== previous.currency)) continue;
    } else if (Number.isFinite(observed) && !validTime) {
      continue;
    }
    LIVE_PRICES[symbol] = info;
  }
}

function getMappedTicker(name, rawTicker, cusip, shareType = 'SH', putCall = null) {
  const id = String(cusip || '').toUpperCase().trim();
  const company = String(name || '').trim();
  const unresolved = id ? `CUSIP:${id}` : `UNMAPPED:${company || rawTicker || 'UNKNOWN'}`;
  // Neither issuer names, inherited tickers nor the old map establish identity.
  // Missing metadata, unreviewed CUSIPs and non-equity instruments fail closed.
  if (!id || !MARKET_SYMBOLS || String(shareType || 'SH').toUpperCase() !== 'SH' || putCall) return unresolved;
  if (MARKET_SYMBOLS.nonEquityCusips[id] || MARKET_SYMBOLS.quarantinedCusips[id]) return unresolved;
  const reviewed = MARKET_SYMBOLS.reviewedCusips[id];
  if (!reviewed || !reviewed.sourceUrl || reviewed.quoteEligible === false) return unresolved;
  const ticker = canonicalTicker(reviewed.ticker);
  return /^[A-Z]{1,5}(?:[.-][A-Z])?$/.test(ticker) ? ticker : unresolved;
}

function holdingIdentity(item, fallback = '') {
  const cusip = String(item.cusip || '').toUpperCase().trim();
  const shareType = String(item.shareType || 'SH').toUpperCase().trim();
  const option = String(item.putCall || item.optionType || '').toUpperCase().trim();
  // A symbol identifies a quote, not a security. Never coalesce absent identities.
  return cusip ? `CUSIP:${cusip}|${shareType}|${option || 'EQUITY'}` : item.securityId || `UNIDENTIFIED:${fallback}`;
}

function portfolioFreshness(guru) {
  if (guru.periodRange) {
    const [start, end] = guru.periodRange;
    return start === end ? `보유 기준일 ${start}` : `보유 기준일 ${start} ~ ${end} · 서로 다른 분기 공시 합산`;
  }
  const period = guru.periodDate || '미확인';
  const filing = guru.filingDate || '미확인';
  const older = guru.periodDate && guru.latestDatasetPeriod && guru.periodDate < guru.latestDatasetPeriod;
  return `보유 기준일 ${period} · 공시일 ${filing}${older ? ' · 이전 분기 자료 (수집된 최신 기준일보다 오래됨)' : ''}`;
}

function hasPrice(value) { return Number.isFinite(value) && value > 0; }
function priceLabel(value) { return hasPrice(value) ? `$${value.toFixed(2)}` : '시세 없음'; }
function filingUnitValue(holding, periods) {
  const { value, shares, shareType, putCall, isOption } = holding;
  return periods.length === 1 && shareType === 'SH' && !putCall && !isOption &&
    Number.isSafeInteger(value) && value > 0 && Number.isSafeInteger(shares) && shares > 0 ? value / shares : null;
}
function filingUnitValueLabel(value) {
  if (!hasPrice(value)) return '—';
  return value < 0.01 ? '< $0.01' : priceLabel(value);
}

function normalizeMacroData(data) {
  if (data && data.schemaVersion === 2) return data;
  return { schemaVersion: 2, status: 'unavailable', legacyRejected: true,
    sources: {}, calendar: [], timeSeries: { treasuryDaily: [] } };
}
function macroFreshness(data) {
  if (!data || data.legacyRejected) return '출처 검증 전 데이터 · 표시 보류';
  const statuses = { success: '수집 완료', partial: '일부 수집 실패', stale: '오래된 관측값 포함', unavailable: '데이터 확인 불가' };
  const sources = Object.values(data.sources || {});
  const stale = sources.some(s => s.status === 'stale');
  const dates = Object.entries(data.sources || {}).filter(([key]) => !key.startsWith('calendar'))
    .map(([, source]) => source.asOf).filter(d => /^\d{4}-\d{2}-\d{2}/.test(d || '')).map(d => d.slice(0, 10)).sort();
  return `${statuses[data.status] || '수집 상태 미확인'}${stale ? ' · 오래된 관측값 포함' : ''}${dates.length ? ` · 관측일 ${dates[0]} ~ ${dates[dates.length - 1]}` : ' · 관측일 미확인'}`;
}

function macroSourceStatus(sources, hasValue) {
  if (sources.some(source => source?.fetchStatus === 'error')) {
    return hasValue ? '수집 실패 · 마지막 확인값 표시' : '수집 실패';
  }
  return hasValue && sources.some(source => source?.status === 'stale') ? '오래된 관측값' : '';
}

function macroCpiSummary(data) {
  const cpi = data.inflation || {};
  const source = data.sources?.blsInflation;
  const month = /^\d{4}-(0[1-9]|1[0-2])$/.test(cpi.period || '') ? cpi.period : '';
  const missingPrior = month && Number.isFinite(cpi.cpiIndex) && cpi.cpiIndex > 0 && cpi.cpiYoY == null;
  const status = macroSourceStatus([source], Boolean(cpi.cpiYoY));
  // The BLS October 2026 notice confirms the missing comparison was not published.
  const missingLabel = month === '2026-10' ? '미발표' : '없음';
  const missing = missingPrior && `${Number(month.slice(0, 4)) - 1}년 ${Number(month.slice(5))}월 비교 지수 ${missingLabel}`;
  return {
    value: cpi.cpiYoY || (missingPrior ? `전년 비교 자료 ${missingLabel}` : '확인 불가'),
    detail: [month && `${Number(month.slice(0, 4))}년 ${Number(month.slice(5))}월`,
      missing || '작년 같은 달 대비', status, '미 노동통계국(BLS)'].filter(Boolean).join(' · ')
  };
}

function quoteFreshness(info) {
  if (!info || !Number.isFinite(info.marketTime) || info.marketTime <= 0) return '시세 관측시각 미확인';
  const time = new Date(info.marketTime * 1000);
  if (!Number.isFinite(time.getTime())) return '시세 관측시각 미확인';
  const age = Date.now() / 1000 - info.marketTime;
  const prefix = age < -300 ? '미래 관측시각 오류 · ' : (info.stale === true || (info.validUntil ? Date.now() / 1000 >= info.validUntil : age > 86400)) ? '과거 시세 · ' : info.validUntil ? '최근 종가 · ' : '';
  return `${prefix}${time.toISOString().replace('T', ' ').slice(0, 16)} UTC`;
}

function insiderCode(item) {
  return String(item.txTypeCode || item.transactionCode || item.transactionType || '').toUpperCase();
}
function insiderLabel(item) {
  const labels = { P: '매수 (P)', S: '매도 (S)', A: '보상 취득 (A)',
    M: '옵션 행사 (M)', C: '전환 (C)', G: '증여 (G)', F: '세금 납부 (F)' };
  return labels[insiderCode(item)] || '기타 / 유형 미확인';
}
let priceRequestId = 0;
let insiderRequestId = 0;

function formatMoney(val) {
  if (!val || val <= 0) return "$0";
  const actualUsd = Number(val);
  if (actualUsd >= 1e12) {
    return `$${(actualUsd / 1e12).toFixed(2)}T`;
  } else if (actualUsd >= 1e9) {
    return `$${(actualUsd / 1e9).toFixed(2)}B`;
  } else if (actualUsd >= 1e6) {
    return `$${(actualUsd / 1e6).toFixed(1)}M`;
  } else if (actualUsd >= 1e3) {
    return `$${(actualUsd / 1e3).toFixed(1)}K`;
  } else {
    return `$${actualUsd.toFixed(0)}`;
  }
}

function isDerivativeOrOption(name, ticker, titleOfClass, holding = {}) {
  // Instrument fields, not issuer wording: a bond ETF or Option Care Health
  // still represents equity shares and must not silently disappear from AUM.
  if (holding.isOption || holding.putCall || holding.optionType) return true;
  const shareType = String(holding.shareType || '').toUpperCase().trim();
  if (shareType && shareType !== 'SH') return true;
  const securityClass = String(holding.securityClass || titleOfClass || '').toUpperCase();
  const rawTicker = String(ticker || '').toUpperCase();
  if (/(?:[ /-]|^)(PUT|CALL)$/.test(rawTicker)) return true;
  if (/\b(?:PUT|CALL|WARRANT|WARRANTS|WTS)\b/.test(securityClass)) return true;
  if (/\b(?:ETF|FUND|TRUST)\b/.test(securityClass)) return false;
  return /\b(?:PRN|NOTE|NOTES|BOND|BONDS|DEBENTURE)\b/.test(securityClass);
}

const state = {
  currentGuruKey: "__GRAND_TOTAL__",
  activeCategory: "ALL",
  activeFilter: "ALL",
  searchQuery: "",
  reportPeriod13F: "",
  sortColumn: "weight",
  sortDirection: "desc",
  visibleColumns: {
    sector: true,
    holders: true,
    shares: true,
    value: true,
    weight: true,
    filingUnitValue: true,
    curPrice: true
  }
};

document.addEventListener("DOMContentLoaded", () => {
  if (document.getElementById("dataHealth")) loadDataHealth();
  initFirebase();
  setupEventListeners();
  initMobileInteractions();
  initFilingDdayCountdown();
  initConsensusTabs();
  switchFilingMode("MACRO");

  // 1분마다 조용히 최신 실시간 시장가 백그라운드 갱신
  setInterval(() => {
    if (SEC_DISPLAY) fetchLivePricesForCurrentView();
    else refreshMacroSnapshot(priceRequestId);
  }, 60000);
});

// 브라우저에서 현재 화면 종목들의 실시간 주가 및 거시경제 지표 온디맨드 조회 (1분 주기 갱신)
async function refreshMacroSnapshot(requestId) {
  const data = await fetchMacroSnapshot();
  if (!data || requestId !== priceRequestId) return;
  MACRO_DATA = normalizeMacroData(data);
  // All macro surfaces redraw from the same complete snapshot.
  await loadAndRenderMacro();
}

async function refreshMarketSymbols(requestId) {
  const res = await fetch("market_symbols.json?_t=" + Date.now()).catch(() => null);
  if (!res || !res.ok) return false;
  const symbols = await res.json().catch(() => null);
  if (requestId !== priceRequestId) return false;
  if (!symbols || !symbols.aliases || !symbols.inactive || !symbols.nonEquityCusips || !symbols.reviewedCusips || !symbols.quarantinedCusips) return false;
  MARKET_SYMBOLS = symbols;
  return true;
}

async function fetchLivePricesForCurrentView() {
  const requestId = ++priceRequestId;
  // Age retained quotes before any network wait, including a hung upstream.
  refreshVisibleQuotes();
  if (!MARKET_SYMBOLS) {
    if (await refreshMarketSymbols(requestId)) processAndRenderHoldingsData(true);
    if (requestId !== priceRequestId) return;
  }
  const guruKey = state.currentGuruKey;
  const guru = GURU_DATABASE[guruKey];
  const stockTickers = (guru && guru.holdings) 
    ? guru.holdings.slice(0, 30).map(h => h.baseTicker || h.ticker).filter(t => t && t.length <= 5 && !t.includes(" ")).join(",")
    : "";

  const macroTickers = "^TNX,^IRX,^FVX,CL=F,GC=F,DX-Y.NYB";
  const allTickers = stockTickers ? `${stockTickers},${macroTickers}` : macroTickers;

  try {
    const res = await fetch(`/api/prices?tickers=${allTickers}`).catch(() => null);
    if (res && res.ok) {
      const data = await res.json();
      if (requestId !== priceRequestId) return;
      mergeObservedPrices(data);
    } else {
      // GitHub Pages 등 정적 호스팅(No-Backend) 환경 Fallback: 1분 주기로 최신 realtime_prices.json 및 latest_macro_indicators.json 폴링
      const priceRes = await fetch("realtime_prices.json?_t=" + Date.now()).catch(() => null);

      if (priceRes && priceRes.ok) {
        const pData = await priceRes.json().catch(() => null);
        if (pData && requestId === priceRequestId) {
          mergeObservedPrices(pData);
        }
      }

    }
    await refreshMacroSnapshot(requestId);
  } catch (e) {
    console.warn('Quote refresh unavailable; retained observations will age normally.', e);
  } finally {
    if (requestId === priceRequestId && guruKey === state.currentGuruKey) refreshVisibleQuotes();
  }
}

function refreshVisibleQuotes() {
  Object.values(GURU_DATABASE).forEach(g => applyLivePricesToHoldings(g.holdings));
  const guru = GURU_DATABASE[state.currentGuruKey];
  if (state.currentFilingType === '13F' && guru) {
    updateSummaryMetrics(guru);
    renderTable(true);
    if (typeof renderTreemap === 'function') renderTreemap(guru.holdings);
  }
  if (typeof renderConsensusWidget === 'function') renderConsensusWidget();
  if (typeof ACTIVE_STOCK_ITEM !== 'undefined' && ACTIVE_STOCK_ITEM) {
    const modal = document.getElementById('stockModal');
    if (modal && modal.classList.contains('show')) {
      const identity = holdingIdentity(ACTIVE_STOCK_ITEM);
      const sourceGuru = typeof ACTIVE_STOCK_GURU_KEY !== 'undefined' && ACTIVE_STOCK_GURU_KEY ? GURU_DATABASE[ACTIVE_STOCK_GURU_KEY] : guru;
      const refreshedItem = (sourceGuru && sourceGuru.holdings || []).find(h => holdingIdentity(h) === identity);
      if (refreshedItem && refreshedItem !== ACTIVE_STOCK_ITEM && ACTIVE_STOCK_ITEM.cusip) {
        // Metadata recovery can replace an unresolved holding with its verified
        // identity. Rebuild the open modal, including links and the holders list.
        ACTIVE_STOCK_ITEM = refreshedItem;
        openStockModal(refreshedItem);
      } else {
        applyLivePricesToHoldings([ACTIVE_STOCK_ITEM]);
        renderStockQuote(ACTIVE_STOCK_ITEM);
      }
    }
  }
}

function applyLivePricesToHoldings(holdings) {
  if (!holdings || !holdings.length) return;
  holdings.forEach(h => {
    const key = canonicalTicker(h.baseTicker || h.ticker);
    const info = LIVE_PRICES[key];
    Object.assign(h, quoteFields(key, info));
  });
}

async function loadSecDisplayInWorker(options = {}) {
  const baseURL = new URL("./", document.baseURI);
  if (typeof Worker === "undefined") return SECDisplayLoader.load({ baseURL, ...options });

  const worker = new Worker(new URL("sec_display_worker.js?v=3", baseURL));
  return new Promise((resolve, reject) => {
    function finish(callback, value) {
      clearTimeout(timeout);
      worker.terminate();
      callback(value);
    }

    const timeout = setTimeout(() => finish(reject, new Error("13F verification timed out")), 60000);
    worker.onmessage = ({ data }) => {
      if (data?.display) finish(resolve, data.display);
      else finish(reject, new Error(data?.error || "13F verification failed"));
    };
    worker.onerror = (event) => finish(reject, new Error(event.message || "13F worker failed to start"));
    worker.onmessageerror = () => finish(reject, new Error("13F worker result could not be read"));
    try {
      worker.postMessage({ config: globalThis.SEC_DISPLAY_CONFIG, ...options });
    } catch (error) {
      finish(reject, error);
    }
  });
}

async function loadRealSecData() {
  if (SEC_DISPLAY && MARKET_SYMBOLS) return;
  if (!secDisplayLoad) {
    const needsHoldings = !SEC_DISPLAY;
    const view = document.getElementById("view13F");
    const status = document.getElementById("sec13FLoading");
    view?.setAttribute("data-loading", "");
    if (status) status.hidden = false;
    secDisplayLoad = (async () => {
      const isRecord = value => value && typeof value === "object" && !Array.isArray(value);
      try {
        const [display, tickerMap, prices, symbols, quarters] = await Promise.all([
          SEC_DISPLAY || loadSecDisplayInWorker(),
          needsHoldings ? loadDashboardSnapshot("ticker_map.json", 5000, isRecord) : null,
          needsHoldings ? loadDashboardSnapshot("realtime_prices.json", 5000, isRecord) : null,
          MARKET_SYMBOLS || loadDashboardSnapshot("market_symbols.json", 5000, value =>
            value?.aliases && value.inactive && value.nonEquityCusips && value.reviewedCusips && value.quarantinedCusips),
          needsHoldings ? SECDisplayLoader.loadQuarterCatalog({
            baseURL: new URL("./", document.baseURI),
            fetch: (url, options) => fetch(url, { ...options, signal: AbortSignal.timeout(5000) })
          }).catch(() => null) : form13FQuarterCatalog
        ]);
        form13FQuarterCatalog = quarters;
        if (symbols) MARKET_SYMBOLS = symbols;
        if (tickerMap) Object.assign(TICKER_MAP, tickerMap);
        mergeObservedPrices(prices);
        RAW_HOLDINGS = display.rows;
        SEC_DISPLAY_ROWS = new WeakSet(RAW_HOLDINGS);
        SEC_DISPLAY = display;
      } catch (error) {
        showUnavailableHoldings();
        console.error("13F 공시 로드 실패:", error);
      } finally {
        view?.removeAttribute("data-loading");
        if (status) status.hidden = true;
      }
      renderPartialCoverage();
      if (SEC_DISPLAY) processAndRenderHoldingsData();
    })().finally(() => { secDisplayLoad = null; });
  }
  await secDisplayLoad;
}

function formatQuarterDisplay(periodStr) {
  if (!periodStr) return "최신 13F 공시";
  
  // YYYY-MM-DD 형식 파싱
  const m = String(periodStr).match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (m) {
    const year = m[1];
    const month = parseInt(m[2], 10);
    const day = m[3];
    let q = 1;
    if (month <= 3) q = 1;
    else if (month <= 6) q = 2;
    else if (month <= 9) q = 3;
    else q = 4;
    return `${year} Q${q} (${year}.${m[2]}.${day} 기준)`;
  }
  
  const qm = String(periodStr).match(/^(\d{4})Q([1-4])/i);
  if (qm) {
    return `${qm[1]} Q${qm[2]} 기준`;
  }
  
  return `${periodStr} 기준`;
}

let DOMINANT_13F_PERIOD = null;

function reportedHoldingChange(shares, priorShares, previousPeriod) {
  const delta = priorShares === null ? null : shares - priorShares;
  const action = delta === null ? "NEW" : delta > 0 ? "ADD" : delta < 0 ? "REDUCE" : "HOLD";
  return {action, delta, priorShares, previousPeriod};
}

function holdingChangeText(item) {
  if (item.change) {
    return {NEW: "신규 공시", ADD: "수량 증가", REDUCE: "수량 감소", HOLD: "수량 동일"}[item.change.action];
  }
  if (item.changeCounts) {
    return [["NEW", "신규"], ["ADD", "증가"], ["REDUCE", "감소"], ["HOLD", "동일"]]
      .filter(([action]) => item.changeCounts[action] > 0)
      .map(([action, label]) => `${label} ${item.changeCounts[action]}`).join(" · ");
  }
  return "비교 자료 없음";
}

function holdingChangeDetail(item) {
  if (!item.change) return "";
  const { previousPeriod, priorShares, delta } = item.change;
  return priorShares === null ? `직전 ${previousPeriod} 공시에서 미확인` :
    `${previousPeriod} ${priorShares.toLocaleString()}주 · ${delta > 0 ? "+" : ""}${delta.toLocaleString()}주`;
}

function hasHoldingChange(item, action) {
  return item.change?.action === action || (item.changeCounts?.[action] || 0) > 0;
}

function form13FHoldingRows() {
  const period = state.reportPeriod13F;
  if (archived13FDisplay) return archived13FDisplay.rows;
  return period ? RAW_HOLDINGS.filter(row => row.period === period) : RAW_HOLDINGS;
}

function processAndRenderHoldingsData(preserveView = false) {
  if (!SEC_DISPLAY || !RAW_HOLDINGS || RAW_HOLDINGS.length === 0) { showUnavailableHoldings(); return; }
  
  try {
    const groups = Object.create(null);
    const grandConsensusMap = Object.create(null);
    const rows = form13FHoldingRows();
    const display = archived13FDisplay || SEC_DISPLAY;
    const scopedPeriod = state.reportPeriod13F;
    let grandTotalAumVal = 0;

    // 데이터셋 전체에서 가장 대표적인(최빈) 분기 말일 추출
    const periodCounts = {};
    rows.forEach(item => {
      if (item.period) {
        periodCounts[item.period] = (periodCounts[item.period] || 0) + 1;
      }
    });
    let dominantPeriod = null;
    let maxCount = 0;
    for (const [p, cnt] of Object.entries(periodCounts)) {
      if (cnt > maxCount) {
        maxCount = cnt;
        dominantPeriod = p;
      }
    }
    DOMINANT_13F_PERIOD = dominantPeriod;
    const knownPeriods = Object.keys(periodCounts).filter(p => /^\d{4}-\d{2}-\d{2}$/.test(p)).sort();
    const latestDatasetPeriod = knownPeriods.at(-1) || null;
    
    rows.forEach((item, rowIndex) => {
      if (!verifiedDisplayRow(item) || (item.schemaVersion !== 3 && isDerivativeOrOption(item.name, item.ticker, item.titleOfClass, item))) return;

      const guruName = item.legalName;
      const fundName = item.legalName;
      if (!groups[guruName]) {
        const initials = fundName.split(" ").map(n => n[0]).join("").slice(0, 2).toUpperCase();
        const guruPeriod = item.period || null;
        groups[guruName] = {
          name: guruName,
          fund: fundName,
          avatar: initials || "CO",
          quarter: formatQuarterDisplay(guruPeriod),
          periodDate: guruPeriod,
          filingDate: item.filingDate || null,
          cik: item.cik,
          sources: (display.sources || []).filter(source => source.cik === item.cik),
          latestDatasetPeriod,
          desc: `${fundName} SEC 신고 법인의 확인된 공시 부분집합. 원래 추적명은 운용 관계의 증명이 아닙니다.`,
          holdingsMap: Object.create(null)
        };
      }
      
      if (!groups[guruName].sources.some(source => source.accession === item.accession)) groups[guruName].sources.push({ accession: item.accession, sourceUrl: item.sourceUrl, period: item.period, filingDate: item.filingDate });
      const baseTicker = getMappedTicker(item.name, item.ticker, item.cusip, item.shareType, item.putCall || item.optionType);
      const cusip = String(item.cusip || '').toUpperCase().trim();
      const securityId = holdingIdentity({ ...item, securityId: null }, rowIndex);
      const shareType = item.shareType || 'SH';
      const putCall = item.putCall || item.optionType || null;
      const hMap = groups[guruName].holdingsMap;
      const accurateSector = getMappedSector(baseTicker, item.sector);

      let displayName = item.name || baseTicker;
      if (baseTicker === "SPY") displayName = "SPDR S&P 500 ETF Trust";
      else if (baseTicker === "IVV") displayName = "iShares Core S&P 500 ETF";
      else if (baseTicker === "QQQ") displayName = "Invesco QQQ Trust";
      else if (baseTicker === "IWM") displayName = "iShares Russell 2000 ETF";
      else if (baseTicker === "GLD") displayName = "SPDR Gold Trust";
      else if (baseTicker === "EEM") displayName = "iShares MSCI Emerging Markets ETF";

      const itemShares = Number(item.shares) || 0;
      const itemVal = Number(item.value) || 0;

      if (!hMap[securityId]) {
        hMap[securityId] = {
          ticker: baseTicker,
          baseTicker: baseTicker,
          name: displayName,
          sector: accurateSector,
          shares: itemShares,
          value: itemVal,
          cusip: cusip,
          securityId, shareType, putCall,
          securityClass: item.securityClass || item.titleOfClass || '',
          periods: new Set(item.period ? [item.period] : []),
          action: "UNKNOWN",
          isOption: item.isOption || false
        };
      } else {
        hMap[securityId].shares += itemShares;
        hMap[securityId].value += itemVal;
        if (item.period) hMap[securityId].periods.add(item.period);
        if (item.action && item.action !== "None" && item.action !== "HOLD") {
          hMap[securityId].action = "UNKNOWN";
        }
      }

      if (!grandConsensusMap[securityId]) {
        grandConsensusMap[securityId] = {
          ticker: baseTicker,
          baseTicker: baseTicker,
          name: displayName,
          sector: accurateSector,
          cusip: cusip,
          securityId, shareType, putCall,
          securityClass: item.securityClass || item.titleOfClass || '',
          periods: new Set(item.period ? [item.period] : []),
          shares: itemShares,
          value: itemVal,
          holders: new Set([guruName])
        };
      } else {
        grandConsensusMap[securityId].shares += itemShares;
        grandConsensusMap[securityId].value += itemVal;
        if (item.period) grandConsensusMap[securityId].periods.add(item.period);
        grandConsensusMap[securityId].holders.add(guruName);
      }
      
      grandTotalAumVal += itemVal;
    });

    Object.keys(groups).forEach(key => {
      const g = groups[key];
      const holdingList = Object.values(g.holdingsMap);
      const comparison = display.comparisons?.get(g.cik);
      if (comparison) g.sources.push(...comparison.sources.map(source => ({...source,
        cik: g.cik, legalName: g.name, period: comparison.previousPeriod})));
      const totalVal = holdingList.reduce((sum, h) => sum + h.value, 0);
      g.rawAum = totalVal;
      g.aum = formatMoney(totalVal);
      
      g.holdings = holdingList.map(h => {
        const weight = totalVal > 0 ? Number(((h.value / totalVal) * 100).toFixed(2)) : 0;
        const periods = Array.from(h.periods).sort();
        
        const realInfo = LIVE_PRICES[h.baseTicker] || LIVE_PRICES[h.ticker];
        const currentQuote = quoteFields(h.baseTicker || h.ticker, realInfo);
        
        const change = comparison?.positions.has(h.cusip) ?
          reportedHoldingChange(h.shares, comparison.positions.get(h.cusip), comparison.previousPeriod) : null;
        if (change) {
          const counts = grandConsensusMap[h.securityId].changeCounts ||= {};
          counts[change.action] = (counts[change.action] || 0) + 1;
        }
        const action = change?.action || (h.isOption ? "PUT" : "UNKNOWN");

        return {
          ticker: h.ticker,
          baseTicker: h.baseTicker,
          name: h.name,
          sector: h.sector,
          cusip: h.cusip,
          securityId: h.securityId,
          shareType: h.shareType,
          putCall: h.putCall,
          securityClass: h.securityClass,
          periodDate: periods.length === 1 ? periods[0] : null,
          periodRange: periods.length ? [periods[0], periods.at(-1)] : null,
          holdersDisplay: "1개사 (단독)",
          action: action,
          change,
          shares: h.shares >= 1000000 ? `${(h.shares / 1000000).toFixed(2)}M` : `${(h.shares / 1000).toFixed(1)}K`,
          rawShares: h.shares,
          value: h.value,
          weight: weight,
          filingUnitValue: filingUnitValue(h, periods),
          ...currentQuote,
          insight: `${h.name} - ${g.name} 포트폴리오의 ${weight}% 차지`
        };
      });

      g.holdings.sort((a, b) => b.weight - a.weight);
    });

    const grandList = Object.values(grandConsensusMap);
    const grandHoldings = grandList.map(h => {
      const weight = grandTotalAumVal > 0 ? Number(((h.value / grandTotalAumVal) * 100).toFixed(2)) : 0;
      const periods = Array.from(h.periods).sort();
      
      const realInfo = LIVE_PRICES[h.baseTicker] || LIVE_PRICES[h.ticker];
      const currentQuote = quoteFields(h.baseTicker || h.ticker, realInfo);
      
      const holderCount = h.holders.size;
      let action = "UNKNOWN";

      return {
        ticker: h.ticker,
        baseTicker: h.baseTicker,
        name: h.name,
        sector: h.sector,
        cusip: h.cusip,
        securityId: h.securityId,
        shareType: h.shareType,
        putCall: h.putCall,
        securityClass: h.securityClass,
        periodDate: periods.length === 1 ? periods[0] : null,
        periodRange: periods.length ? [periods[0], periods.at(-1)] : null,
        holders: holderCount,
        holdersList: Array.from(h.holders),
        holdersDisplay: `${holderCount}개사 보유`,
        action: action,
        changeCounts: h.changeCounts,
        shares: h.shares >= 1000000 ? `${(h.shares / 1000000).toFixed(2)}M` : `${(h.shares / 1000).toFixed(1)}K`,
        rawShares: h.shares,
        value: h.value,
        weight: weight,
        filingUnitValue: filingUnitValue(h, periods),
        ...currentQuote,
        insight: `확인된 공시 부분집합 내 ${holderCount}개 SEC 신고 법인의 공통 보고 종목`
      };
    });

    grandHoldings.sort((a, b) => b.value - a.value);

    GURU_DATABASE = {
      "__GRAND_TOTAL__": {
        name: scopedPeriod ? "선택 분기 공시 합계" : "확인된 공시 부분집합",
        fund: scopedPeriod ? `${Object.keys(groups).length}개 SEC 신고 법인` : "43/50 추적명 · 42개 SEC 신고 법인 · 7개 검증 중",
        avatar: "ALL",
        aum: grandHoldings.length ? formatMoney(grandTotalAumVal) : "확인된 수치 없음",
        rawAum: grandHoldings.length ? grandTotalAumVal : null,
        quarter: `${formatQuarterDisplay(dominantPeriod)} 종합`,
        periodDate: dominantPeriod,
        periodRange: knownPeriods.length ? [knownPeriods[0], latestDatasetPeriod] : null,
        desc: scopedPeriod ? "같은 기준일의 확인된 SEC 공시 주식 보유분을 합산합니다." :
          "서로 다른 기준일의 확인된 SEC 공시 부분집합만 합산합니다. 전체 커버리지나 현재 실시간 포트폴리오가 아닙니다.",
        sources: Object.values(groups).flatMap(group => group.sources),
        holdings: grandHoldings
      },
      ...groups
    };

    if (preserveView && state.currentGuruKey !== '__CUSTOM_GROUP__' && !GURU_DATABASE[state.currentGuruKey]) {
      state.currentGuruKey = '__GRAND_TOTAL__';
    }
    renderCategoryTabs();
    renderGuruSidebar();
    if (preserveView && state.currentGuruKey === '__CUSTOM_GROUP__') {
      buildCustomGroupPortfolio(true);
    } else if (preserveView) {
      if (state.currentFilingType === '13F') loadGuruData(state.currentGuruKey);
    } else {
      selectGuru("__GRAND_TOTAL__");
    }
    renderConsensusWidget(preserveView ? undefined : "HOLDERS");

  } catch (err) {
    console.error("데이터 로드 실패:", err);
  }
}

function buildCustomGroupPortfolio(preserveView = false) {
  const favs = getFavorites();
  if (favs.length === 0 && !preserveView) {
    alert("먼저 사이드바에서 관심 있는 운용사 옆의 별표를 1개 이상 눌러 즐겨찾기에 등록해 주세요.");
    return;
  }
  const included = favs.filter(key => GURU_DATABASE[key]);

  const customConsensusMap = Object.create(null);
  let customTotalAumVal = 0;

  included.forEach(guruKey => {
    const guru = GURU_DATABASE[guruKey];
    if (!guru || !guru.holdings) return;

    guru.holdings.forEach((h, rowIndex) => {
      const ticker = h.baseTicker || h.ticker;
      const securityId = holdingIdentity(h, `${guruKey}:${rowIndex}`);
      const periods = h.periodRange || (h.periodDate ? [h.periodDate] : []);
      if (!customConsensusMap[securityId]) {
        customConsensusMap[securityId] = {
          ticker: ticker,
          baseTicker: h.baseTicker || ticker,
          name: h.name,
          sector: h.sector,
          cusip: h.cusip,
          securityId,
          shareType: h.shareType || 'SH',
          putCall: h.putCall || null,
          securityClass: h.securityClass || '',
          periods: new Set(periods),
          shares: Number(h.rawShares) || 0,
          value: Number(h.value) || 0,
          holders: new Set([guru.name])
        };
      } else {
        customConsensusMap[securityId].shares += (Number(h.rawShares) || 0);
        customConsensusMap[securityId].value += (Number(h.value) || 0);
        periods.forEach(period => customConsensusMap[securityId].periods.add(period));
        customConsensusMap[securityId].holders.add(guru.name);
      }
      if (h.change) {
        const counts = customConsensusMap[securityId].changeCounts ||= {};
        counts[h.change.action] = (counts[h.change.action] || 0) + 1;
      }
      customTotalAumVal += Number(h.value) || 0;
    });
  });

  const customList = Object.values(customConsensusMap);
  const customHoldings = customList.map(h => {
    const weight = customTotalAumVal > 0 ? Number(((h.value / customTotalAumVal) * 100).toFixed(2)) : 0;
    const holderCount = h.holders.size;
    const periods = Array.from(h.periods).sort();
    return {
      ticker: h.ticker,
      baseTicker: h.baseTicker,
      name: h.name,
      sector: h.sector,
      cusip: h.cusip,
      securityId: h.securityId,
      shareType: h.shareType,
      putCall: h.putCall,
      securityClass: h.securityClass,
      periodDate: periods.length === 1 ? periods[0] : null,
      periodRange: periods.length ? [periods[0], periods.at(-1)] : null,
      holders: holderCount,
      holdersList: Array.from(h.holders),
      holdersDisplay: `${holderCount}개사 보유`,
      action: "UNKNOWN",
      changeCounts: h.changeCounts,
      shares: h.shares >= 1000000 ? `${(h.shares / 1000000).toFixed(2)}M` : `${(h.shares / 1000).toFixed(1)}K`,
      rawShares: h.shares,
      value: h.value,
      weight: weight,
      filingUnitValue: filingUnitValue(h, periods),
      ...quoteFields(h.baseTicker || h.ticker, LIVE_PRICES[canonicalTicker(h.baseTicker || h.ticker)]),
      insight: `집계에 포함된 즐겨찾기 운용사 ${included.length}곳 중 ${holderCount}곳이 보고한 종목`
    };
  });

  customHoldings.sort((a, b) => b.value - a.value);

  const selectedPeriods = included.map(key => GURU_DATABASE[key].periodDate).filter(Boolean).sort();
  GURU_DATABASE["__CUSTOM_GROUP__"] = {
    name: "즐겨찾기 묶어보기",
    fund: `집계에 포함된 운용사 ${included.length}곳`,
    avatar: "FAV",
    aum: customHoldings.length ? formatMoney(customTotalAumVal) : "확인된 수치 없음",
    rawAum: customHoldings.length ? customTotalAumVal : null,
    quarter: `${formatQuarterDisplay(DOMINANT_13F_PERIOD)} 맞춤 종합`,
    periodDate: DOMINANT_13F_PERIOD,
    periodRange: selectedPeriods.length ? [selectedPeriods[0], selectedPeriods.at(-1)] : null,
    desc: customHoldings.length ? "선택한 SEC 신고 법인들의 확인된 공시 부분집합 합산입니다." :
      "현재 범위에 집계할 즐겨찾기 운용사의 공시가 없습니다.",
    sources: (GURU_DATABASE.__GRAND_TOTAL__?.sources || SEC_DISPLAY?.sources || []).filter(source => included.some(key => GURU_DATABASE[key].cik === source.cik)),
    holdings: customHoldings
  };

  if (preserveView) {
    if (state.currentFilingType === '13F') loadGuruData('__CUSTOM_GROUP__');
  } else {
    selectGuru("__CUSTOM_GROUP__");
  }
}

function renderCategoryTabs() {
  const container = document.querySelector(".guru-selector-box");
  if (!container) return;

  let existing = document.getElementById("guruCategoryTabs");
  if (!existing) {
    existing = document.createElement("div");
    existing.id = "guruCategoryTabs";
    existing.className = "guru-cat-filters";
    const lbl = container.querySelector(".section-label");
    if (lbl) lbl.after(existing);
  }

  const favs = getFavorites();
  const favCount = favs.length;

  const subtextEl = document.getElementById("customGroupSubtext");
  if (subtextEl) {
    subtextEl.innerText = `내가 찜한 ${favCount}개 운용사 합산`;
  }

  if (CURRENT_USER) {
    existing.innerHTML = `
      <div class="cat-pill-row">
        <button class="cat-pill ${state.activeCategory === 'ALL' ? 'active' : ''}" data-cat="ALL">전체</button>
        <button class="cat-pill ${state.activeCategory === 'FAV' ? 'active' : ''}" data-cat="FAV">즐겨찾기 (${favCount})</button>
        <button class="cat-pill ${state.activeCategory === 'TOP20' ? 'active' : ''}" data-cat="TOP20">Top 20</button>
      </div>
    `;
  } else {
    existing.innerHTML = `
      <div class="cat-pill-row">
        <button class="cat-pill ${state.activeCategory === 'ALL' ? 'active' : ''}" data-cat="ALL">전체</button>
        <button class="cat-pill ${state.activeCategory === 'TOP20' ? 'active' : ''}" data-cat="TOP20">Top 20</button>
      </div>
    `;
  }

  existing.querySelectorAll(".cat-pill").forEach(btn => {
    btn.onclick = () => {
      existing.querySelectorAll(".cat-pill").forEach(b => b.classList.remove("active"));
      btn.classList.add("active");
      state.activeCategory = btn.dataset.cat;
      renderGuruSidebar();
    };
  });
}

function renderGuruSidebar() {
  const listEl = document.getElementById("guruList");
  if (!listEl) return;
  listEl.innerHTML = "";

  const favs = getFavorites();
  const subtextEl = document.getElementById("customGroupSubtext");
  if (subtextEl) {
    const count = state.reportPeriod13F ? favs.filter(key => GURU_DATABASE[key]).length : favs.length;
    subtextEl.innerText = `내가 찜한 ${count}개 운용사 합산`;
  }

  const scope = document.getElementById("grandTotalScope");
  if (scope) scope.textContent = state.reportPeriod13F ?
    GURU_DATABASE.__GRAND_TOTAL__.fund : "43/50 추적명 · 42개 SEC 신고 법인";
  const btnGrand = document.getElementById("btnGrandTotal");
  if (btnGrand) {
    btnGrand.classList.toggle("active", state.currentGuruKey === "__GRAND_TOTAL__");
  }

  const btnCustom = document.getElementById("btnCustomGroup");
  if (btnCustom) {
    btnCustom.classList.toggle("active", state.currentGuruKey === "__CUSTOM_GROUP__");
  }

  let keys = Object.keys(GURU_DATABASE).filter(k => k !== "__GRAND_TOTAL__" && k !== "__CUSTOM_GROUP__");

  // 1차 기준: 총 운용자산 규모(AUM) 내림차순 정렬
  keys.sort((a, b) => (GURU_DATABASE[b].rawAum || 0) - (GURU_DATABASE[a].rawAum || 0));

  if (CURRENT_USER && state.activeCategory === "FAV") {
    keys = keys.filter(k => favs.includes(k));
  } else if (state.activeCategory === "TOP20") {
    keys = keys.slice(0, 20);
  } else if (CURRENT_USER) {
    // [전체] 탭일 때는 즐겨찾기(★) 운용사 최상단 배치
    const favKeys = keys.filter(k => favs.includes(k));
    const nonFavKeys = keys.filter(k => !favs.includes(k));
    keys = [...favKeys, ...nonFavKeys];
  }

  keys.forEach(key => {
    const guru = GURU_DATABASE[key];
    const isFav = favs.includes(key);

    const row = document.createElement("div");
    row.className = "guru-row-item";

    if (CURRENT_USER) {
      const starBtn = document.createElement("button");
      starBtn.className = `star-btn ${isFav ? 'starred' : ''}`;
      starBtn.innerHTML = isFav ? "★" : "☆";
      starBtn.title = isFav ? "즐겨찾기 해제" : "즐겨찾기 추가";
      starBtn.onclick = (e) => {
        e.stopPropagation();
        toggleFavorite(key);
      };
      row.appendChild(starBtn);
    }

    const btn = document.createElement("button");
    btn.className = `guru-card-btn ${key === state.currentGuruKey ? 'active' : ''}`;
    btn.onclick = () => selectGuru(key);

    btn.innerHTML = `
      <div class="guru-mini-avatar">${escapeHtml(guru.avatar || 'CO')}</div>
      <div class="guru-card-info">
        <h4>${escapeHtml(guru.fund || guru.name)}</h4>
        <p>${escapeHtml(guru.name)} · <small class="text-green">${escapeHtml(guru.aum || '')}</small></p>
      </div>
    `;

    row.appendChild(btn);
    listEl.appendChild(row);
  });
}

function selectGuru(key) {
  state.currentGuruKey = key;
  if (state.currentFilingType !== "13F") return;
  state.activeFilter = "ALL";
  state.searchQuery = "";
  const sInput = document.getElementById("searchInput");
  if (sInput) sInput.value = "";
  
  document.querySelectorAll("#filterTabs .filter-tab").forEach(tab => {
    tab.classList.toggle("active", tab.dataset.filter === "ALL");
    tab.setAttribute("aria-pressed", String(tab.dataset.filter === "ALL"));
  });

  renderGuruSidebar();
  loadGuruData(key);

  // 운용사 전환 시 즉시 실시간가 온디맨드 fetch
  fetchLivePricesForCurrentView();
}

function loadGuruData(key) {
  const guru = GURU_DATABASE[key];
  if (!guru) return;
  applyLivePricesToHoldings(guru.holdings);

  document.getElementById("form13FHoldingsSection")?.setAttribute("aria-label", `${guru.name} 보유 종목`);
  const isSpecial = key === "__GRAND_TOTAL__" || key === "__CUSTOM_GROUP__";
  const elName = document.getElementById("currentGuruName");
  if (elName) elName.innerText = isSpecial ? guru.name : (guru.fund || guru.name);
  const elFund = document.getElementById("currentFundName");
  if (elFund) elFund.innerText = isSpecial ? guru.fund : guru.name;
  const elQuarter = document.getElementById("currentQuarter");
  if (elQuarter) {
    elQuarter.innerText = guru.quarter;
    elQuarter.title = "SEC 13F 공시 규정에 따라 각 분기 마지막 거래일 시장 마감 기준 보유 현황입니다.";
  }
  const elDesc = document.getElementById("currentGuruDesc");
  if (elDesc) elDesc.innerText = `${guru.desc} · ${portfolioFreshness(guru)}`;

  renderSelectedSources(guru);
  updateSummaryMetrics(guru);
  renderSectorBreakdown(guru.holdings);
  renderTreemap(guru.holdings);
  renderTable();
}

function updateSummaryMetrics(guru) {
  if (!guru) return;

  const elAum = document.getElementById("metricTotalAum");
  if (elAum) elAum.innerText = guru.aum || "-";

  const isGrandTotal = state.currentGuruKey === "__GRAND_TOTAL__" || state.currentGuruKey === "__CUSTOM_GROUP__";
  const elHoldings = document.getElementById("metricTotalHoldings");
  const elTopBuy = document.getElementById("metricTopBuy");
  const elTopBuySub = document.getElementById("metricTopBuySub");
  const elTopHold = document.getElementById("metricTopHolding");
  const elTopHoldSub = document.getElementById("metricTopHoldingSub");
  
  [elTopBuy, elTopHold].forEach(el => { if (el) el.innerText = '-'; });
  [elTopBuySub, elTopHoldSub].forEach(el => { if (el) el.innerText = '확인 가능한 데이터 없음'; });
  if (isGrandTotal) {
    if (elHoldings) elHoldings.innerText = `총 분석 종목 ${guru.holdings.length}개`;
    
    const sortedByHolders = [...guru.holdings].sort((a, b) => (b.holders || 1) - (a.holders || 1));
    const topHolderPick = sortedByHolders[0];
    if (topHolderPick && elTopBuy) {
      elTopBuy.innerHTML = `${escapeHtml(topHolderPick.ticker)} <small class="text-green">${topHolderPick.holders}개사 보유</small>`;
      if (elTopBuySub) elTopBuySub.innerText = `${topHolderPick.name} (${formatMoney(topHolderPick.value)})`;
    }

    const top1 = guru.holdings[0];
    if (top1 && elTopHold) {
      elTopHold.innerHTML = `${escapeHtml(top1.ticker)} <small>${top1.weight}%</small>`;
      if (elTopHoldSub) elTopHoldSub.innerText = `${top1.name} (${formatMoney(top1.value)})`;
    }
  } else {
    if (elHoldings) elHoldings.innerText = `보유 종목 ${guru.holdings.length}개`;

    const buyPicks = guru.holdings.filter(h => h.action === "NEW" || h.action === "ADD");
    if (buyPicks.length > 0 && elTopBuy) {
      const topBuy = buyPicks[0];
      elTopBuy.innerHTML = `${escapeHtml(topBuy.ticker)} <small class="text-green">${escapeHtml(holdingChangeText(topBuy))}</small>`;
      if (elTopBuySub) elTopBuySub.innerText = `${topBuy.name} (${formatMoney(topBuy.value)})`;
    }

    const top1 = guru.holdings[0];
    if (top1 && elTopHold) {
      elTopHold.innerHTML = `${escapeHtml(top1.ticker)} <small>${top1.weight}%</small>`;
      if (elTopHoldSub) elTopHoldSub.innerText = `${top1.name} (${formatMoney(top1.value)})`;
    }
  }
}

// 기능 3: 섹터(산업군) 자금 쏠림 비중 분석 위젯 렌더링
function renderSectorBreakdown(holdings) {
  const barContainer = document.getElementById("sectorStackedBar");
  const legendContainer = document.getElementById("sectorLegend");
  if (!barContainer || !legendContainer || !holdings) return;

  barContainer.innerHTML = "";
  legendContainer.innerHTML = "";

  const sectorTotals = {};
  let totalVal = 0;

  holdings.forEach(h => {
    const sec = h.sector || "Other";
    const v = Number(h.value) || 0;
    sectorTotals[sec] = (sectorTotals[sec] || 0) + v;
    totalVal += v;
  });

  if (totalVal <= 0) return;

  const sortedSectors = Object.entries(sectorTotals)
    .map(([sec, val]) => ({ sector: sec, val: val, pct: (val / totalVal) * 100 }))
    .sort((a, b) => b.val - a.val);

  sortedSectors.forEach(item => {
    if (item.pct < 0.5) return;
    const color = SECTOR_COLORS[item.sector] || SECTOR_COLORS.Other;

    // 스택 바 세그먼트
    const seg = document.createElement("div");
    seg.className = "sector-segment";
    seg.style.width = `${item.pct}%`;
    seg.style.backgroundColor = color;
    seg.title = `${item.sector}: ${item.pct.toFixed(1)}% (${formatMoney(item.val)})`;
    barContainer.appendChild(seg);

    // 레전드 태그
    const tag = document.createElement("div");
    tag.className = "sector-legend-tag";
    tag.innerHTML = `
      <span class="sector-dot" style="background-color: ${color};"></span>
      <span>${escapeHtml(item.sector)} <strong>${item.pct.toFixed(1)}%</strong></span>
    `;
    legendContainer.appendChild(tag);
  });
}

// 2D Squarified Treemap 분할 알고리즘 (Finviz / Bloomberg 스타일)
function computeSquarifiedTreemap(items, x, y, width, height) {
  if (!items || items.length === 0) return [];
  if (items.length === 1) {
    return [{ item: items[0].raw, x, y, width, height }];
  }

  const totalValue = items.reduce((sum, d) => sum + d.val, 0);
  if (totalValue <= 0) return [];

  const results = [];
  const isHorizontal = width >= height;

  let bestRatio = Infinity;
  let splitIndex = 1;
  let currentSum = 0;

  for (let i = 0; i < items.length; i++) {
    currentSum += items[i].val;
    const sliceFraction = currentSum / totalValue;
    const sliceLength = isHorizontal ? width * sliceFraction : height * sliceFraction;
    const otherLength = isHorizontal ? height : width;

    let maxRatio = 0;
    for (let j = 0; j <= i; j++) {
      const itemDim = otherLength * (items[j].val / currentSum);
      const ratio = Math.max(sliceLength / Math.max(itemDim, 1), itemDim / Math.max(sliceLength, 1));
      if (ratio > maxRatio) maxRatio = ratio;
    }

    if (maxRatio <= bestRatio) {
      bestRatio = maxRatio;
      splitIndex = i + 1;
    } else {
      break;
    }
  }

  const sliceGroup = items.slice(0, splitIndex);
  const restGroup = items.slice(splitIndex);
  const sliceSum = sliceGroup.reduce((s, d) => s + d.val, 0);
  const sliceFraction = sliceSum / totalValue;

  if (isHorizontal) {
    const sliceWidth = width * sliceFraction;
    let currY = y;
    sliceGroup.forEach(d => {
      const h = height * (d.val / sliceSum);
      results.push({ item: d.raw, x, y: currY, width: sliceWidth, height: h });
      currY += h;
    });
    if (restGroup.length > 0) {
      const restResults = computeSquarifiedTreemap(restGroup, x + sliceWidth, y, width - sliceWidth, height);
      return results.concat(restResults);
    }
    return results;
  } else {
    const sliceHeight = height * sliceFraction;
    let currX = x;
    sliceGroup.forEach(d => {
      const w = width * (d.val / sliceSum);
      results.push({ item: d.raw, x: currX, y, width: w, height: sliceHeight });
      currX += w;
    });
    if (restGroup.length > 0) {
      const restResults = computeSquarifiedTreemap(restGroup, x, y + sliceHeight, width, height - sliceHeight);
      return results.concat(restResults);
    }
    return results;
  }
}

// 대표 브랜드명 정제 매핑 (트리맵 등에서 불필요하게 잘리지 않고 깔끔하게 표기)
const CLEAN_COMPANY_NAMES = {
  "NVDA": "Nvidia",
  "AAPL": "Apple",
  "GOOGL": "Alphabet (Google)",
  "GOOG": "Alphabet (Google)",
  "MSFT": "Microsoft",
  "AMZN": "Amazon",
  "META": "Meta Platforms",
  "TSLA": "Tesla",
  "AMD": "AMD",
  "MU": "Micron",
  "AXP": "American Express",
  "BAC": "Bank of America",
  "KO": "Coca-Cola",
  "SPY": "SPDR S&P 500 ETF",
  "QQQ": "Invesco QQQ ETF",
  "IVV": "iShares S&P 500",
  "AVGO": "Broadcom",
  "TSM": "TSMC",
  "NFLX": "Netflix",
  "BABA": "Alibaba",
  "INTC": "Intel",
  "CVX": "Chevron",
  "OXY": "Occidental",
  "CB": "Chubb",
  "IWM": "iShares Russell 2000",
  "SANDI": "SanDisk",
  "SPACE": "Space Exploration",
  "VANEC": "VanEck Bitcoin ETF",
  "MCO": "Moody's",
  "V": "Visa",
  "MELI": "MercadoLibre",
  "LRCX": "Lam Research",
  "GE": "GE Aerospace"
};

function getCleanCompanyName(ticker, rawName) {
  if (CLEAN_COMPANY_NAMES[ticker]) return CLEAN_COMPANY_NAMES[ticker];
  if (!rawName) return ticker;
  // 법인 접미사 깔끔하게 정돈
  return rawName
    .replace(/\s+(CORP|CORPORATION|INC|CO|LTD|LLC|PLC|LP|HOLDINGS|HOLDING)\b.*$/i, '')
    .trim();
}

function renderTreemap(holdings) {
  const container = document.getElementById("treemapContainer");
  if (!container || !holdings) return;
  container.innerHTML = "";

  // 상위 28대 핵심 종목 선별
  const displayHoldings = holdings.slice(0, 28);
  if (displayHoldings.length === 0) return;

  const totalWeight = displayHoldings.reduce((sum, h) => sum + Math.max(Number(h.weight) || 0.1, 0.05), 0);
  const items = displayHoldings.map(h => ({
    val: Math.max(Number(h.weight) || 0.1, 0.05),
    raw: h
  }));

  const containerWidth = container.clientWidth || 1000;
  const containerHeight = 520;

  const tiles = computeSquarifiedTreemap(items, 0, 0, containerWidth, containerHeight);

  const tooltip = document.getElementById("treemapTooltip");

  tiles.forEach(t => {
    const item = t.item;
    const tile = document.createElement("div");
    tile.className = 'treemap-tile'; tile.classList.add(['UNKNOWN','HOLD','PUT','CALL','NEW','ADD','REDUCE'].includes(item.action) ? item.action : 'UNKNOWN');
    
    // 크기 구분 클래스 (폭 85px 미만 또는 높이 65px 미만 시 소형 모드)
    const area = t.width * t.height;
    if (area > 24000 || (item.weight && item.weight >= 8.0)) {
      tile.classList.add("tile-large");
    } else if (t.width < 90 || t.height < 65 || area < 6500) {
      tile.classList.add("tile-small");
    }

    // 위치 및 크기 배치 (px)
    tile.style.left = `${t.x}px`;
    tile.style.top = `${t.y}px`;
    tile.style.width = `${t.width}px`;
    tile.style.height = `${t.height}px`;

    const hasRoomForName = t.height >= 60 && t.width >= 85;
    const cleanName = getCleanCompanyName(item.ticker, item.name);

    tile.innerHTML = `
      <div class="tile-top">
        <span class="tile-ticker">${escapeHtml(item.ticker)}</span>
        <div class="tile-badges">
          ${item.change ? `<span class="tile-action ${escapeHtml(item.action)}">${escapeHtml(holdingChangeText(item))}</span>` : ''}
        </div>
      </div>
      ${hasRoomForName ? `<div class="tile-name" title="${escapeHtml(item.name)}">${escapeHtml(cleanName)}</div>` : ''}
      <div class="tile-bottom">
        <span class="tile-weight">${item.weight}%</span>
        ${hasPrice(item.curPrice) ? `<span class="tile-price">${escapeHtml(priceLabel(item.curPrice))}</span>` : ''}
      </div>
    `;

    // 인터랙티브 플로팅 툴팁(Toast) 이벤트
    if (tooltip) {
      tile.addEventListener("mouseenter", (e) => {
        tooltip.innerHTML = `
          <div class="tooltip-header">
            <span class="tooltip-ticker">${escapeHtml(item.ticker)}</span>
            <div class="tooltip-badges">
              <span class="tile-action ${escapeHtml(item.action)}">${escapeHtml(holdingChangeText(item))}</span>
            </div>
          </div>
          <div class="tooltip-name">${escapeHtml(item.name || cleanName)}</div>
          <div class="tooltip-grid">
            <div class="tooltip-row">
              <span class="tooltip-label">포트폴리오 비중</span>
              <span class="tooltip-val" style="color:var(--spotify-green)">${item.weight}%</span>
            </div>
            <div class="tooltip-row">
              <span class="tooltip-label">총 평가 금액</span>
              <span class="tooltip-val">${formatMoney(item.value)}</span>
            </div>
            ${hasPrice(item.curPrice) ? `<div class="tooltip-row">
              <span class="tooltip-label">최근 조회 시세</span>
              <span class="tooltip-val">${escapeHtml(priceLabel(item.curPrice))}</span>
            </div>` : ''}
          </div>
        `;
        tooltip.style.left = `${e.clientX}px`;
        tooltip.style.top = `${e.clientY}px`;
        tooltip.classList.add("show");
      });

      tile.addEventListener("mousemove", (e) => {
        tooltip.style.left = `${e.clientX}px`;
        tooltip.style.top = `${e.clientY}px`;
      });

      tile.addEventListener("mouseleave", () => {
        tooltip.classList.remove("show");
      });
    }

    tile.onclick = () => {
      if (tooltip) tooltip.classList.remove("show");
      openStockModal(item);
    };
    container.appendChild(tile);
  });
}

// 윈도우 리사이즈 시 트리맵 및 매크로 차트 자동 재계산
window.addEventListener("resize", () => {
  const guru = GURU_DATABASE[state.currentGuruKey];
  if (guru && guru.holdings) {
    renderTreemap(guru.holdings);
  }
  const vMacro = document.getElementById("viewMacro");
  if (vMacro && vMacro.style.display !== "none") {
    renderYieldTimeSeriesChart(macroChartState.yieldPeriod);
    renderSpreadTimeSeriesChart(macroChartState.spreadPeriod);
  }
});

let CURRENT_FILTERED_ITEMS = [];
let CURRENT_PAGE_INDEX = 1;
const PAGE_SIZE = 60;

let form13FUnreportedArchive = null;

function form13FPreviousPeriod(period) {
  const [year, month] = period.split('-').map(Number);
  return new Date(Date.UTC(year, month - 3, 0)).toISOString().slice(0, 10);
}

function unreported13FHoldings(current, previous, cik, period, priorPeriod) {
  const verified = (display, date) => display.coverage.labels.some(label =>
    label.status === 'available' && label.cik === cik && label.reportDate === date);
  if (!verified(current, period) || !verified(previous, priorPeriod)) return null;

  const currentCusips = new Set(current.rows.filter(row => row.cik === cik && row.period === period)
    .map(row => row.cusip.toUpperCase()));
  const missing = new Map();
  for (const row of previous.rows) {
    if (row.cik !== cik || row.period !== priorPeriod || row.shares <= 0) continue;
    const cusip = row.cusip.toUpperCase();
    if (currentCusips.has(cusip)) continue;
    const holding = missing.get(cusip);
    if (holding) holding.shares += row.shares;
    else missing.set(cusip, {cusip, name: row.name, shares: row.shares});
  }
  return [...missing.values()].filter(item => Number.isSafeInteger(item.shares))
    .sort((a, b) => b.shares - a.shares || a.name.localeCompare(b.name));
}

async function renderForm13FUnreported(guru) {
  const status = document.getElementById('form13FUnreportedStatus');
  const sources = document.getElementById('form13FUnreportedSources');
  const tbody = document.getElementById('form13FUnreportedRows');
  const table = document.getElementById('form13FUnreportedTable');
  const period = guru.periodDate;
  const previousPeriod = form13FPreviousPeriod(period);
  const current = archived13FDisplay || SEC_DISPLAY;
  const isCurrent = () => state.currentFilingType === '13F' &&
    GURU_DATABASE[state.currentGuruKey] === guru && state.activeFilter === 'UNREPORTED';
  const unavailable = '이 운용사의 연속 두 분기 보유표를 확인할 수 없습니다.';
  table.hidden = true;
  sources.replaceChildren();
  tbody.replaceChildren();
  if (!form13FQuarterCatalog?.[previousPeriod]) {
    status.textContent = unavailable;
    return;
  }

  status.textContent = '직전 분기 공시를 확인하고 있습니다.';
  if (form13FUnreportedArchive?.period !== previousPeriod) {
    form13FUnreportedArchive = {period: previousPeriod, display: loadSecDisplayInWorker({reportPeriod: previousPeriod})};
  }
  const request = form13FUnreportedArchive;
  try {
    const previous = await request.display;
    if (!isCurrent()) return;
    const missing = unreported13FHoldings(current, previous, guru.cik, period, previousPeriod);
    if (!missing) {
      status.textContent = unavailable;
      return;
    }
    sources.replaceChildren();
    for (const [display, date, label] of [[previous, previousPeriod, '직전 분기'], [current, period, '이번 분기']]) {
      const filings = display.sources.filter(source => source.cik === guru.cik && source.period === date);
      for (const filing of filings) {
        const url = safeSecUrl(filing.sourceUrl);
        if (url === '#') continue;
        const link = document.createElement('a');
        link.className = 'sec-doc-link';
        link.href = url;
        link.target = '_blank';
        link.rel = 'noopener noreferrer';
        link.textContent = `${label} SEC 원문${filings.length > 1 ? ` · ${filing.filingDate}` : ''}`;
        sources.appendChild(link);
      }
    }

    const query = state.searchQuery.trim().toLowerCase();
    const rows = missing.map(item => ({
      ...item, ticker: getMappedTicker(item.name, '', item.cusip)
    })).filter(item => [item.name, item.ticker, item.cusip].some(value => value.toLowerCase().includes(query)));
    tbody.innerHTML = rows.map(item => `<tr>
      <td><strong>${escapeHtml(item.name)}</strong><small class="form4-secondary">${escapeHtml(item.ticker)}</small></td>
      <td><time datetime="${previousPeriod}">${previousPeriod}</time></td>
      <td class="text-right">${item.shares.toLocaleString('ko-KR')}주</td>
      <td>미보고</td>
    </tr>`).join('');
    table.hidden = rows.length === 0;
    status.textContent = !missing.length ? '이번 분기 미보고 종목이 없습니다.' :
      !rows.length ? '검색 기준에 맞는 미보고 종목이 없습니다.' :
      `보유 기준일 ${previousPeriod} → ${period} · ${rows.length.toLocaleString('ko-KR')}종목`;
  } catch (error) {
    if (form13FUnreportedArchive === request) form13FUnreportedArchive = null;
    if (isCurrent()) status.textContent = '직전 분기 공시를 불러오지 못했습니다. 다시 시도해 주세요.';
    console.warn('Form 13F 직전 분기 비교 실패:', error);
  }
}

function renderTable(preservePages = false) {
  const pageCount = preservePages ? Math.max(1, CURRENT_PAGE_INDEX - 1) : 1;
  const guru = GURU_DATABASE[state.currentGuruKey];
  if (!guru) return;

  const tbody = document.getElementById("tableBody");
  if (!tbody) return;
  tbody.innerHTML = "";
  CURRENT_PAGE_INDEX = 1;
  const unreported = document.querySelector?.('#filterTabs [data-filter="UNREPORTED"]');
  if (unreported) {
    const show = Boolean(guru.cik && guru.periodDate && state.activeFilter === 'UNREPORTED');
    unreported.hidden = !guru.cik || !guru.periodDate;
    if (unreported.hidden && state.activeFilter === 'UNREPORTED') {
      state.activeFilter = 'ALL';
      document.querySelectorAll('#filterTabs [data-filter]').forEach(tab => {
        const active = tab.dataset.filter === 'ALL';
        tab.classList.toggle('active', active);
        tab.setAttribute('aria-pressed', String(active));
      });
    }
    document.getElementById('form13FUnreported').hidden = !show;
    document.getElementById('form13FReported').hidden = show;
    document.getElementById('form13FReportedNotes').hidden = show;
    document.querySelector('#form13FHoldingsSection .column-customizer').hidden = show;
    const search = document.getElementById('searchInput');
    search.placeholder = show ? '티커, 종목명, CUSIP 검색...' : '티커, 종목명, 섹터 검색...';
    if (show) {
      CURRENT_FILTERED_ITEMS = [];
      void renderForm13FUnreported(guru);
      return;
    }
  }

  CURRENT_FILTERED_ITEMS = guru.holdings.filter(item => {
    if (state.searchQuery) {
      const q = state.searchQuery.toLowerCase();
      const match = item.ticker.toLowerCase().includes(q) ||
                    item.name.toLowerCase().includes(q) ||
                    item.sector.toLowerCase().includes(q);
      if (!match) return false;
    }

    if (["NEW", "ADD", "REDUCE"].includes(state.activeFilter)) return hasHoldingChange(item, state.activeFilter);
    if (state.activeFilter === "CONVICTION") return item.weight >= 5.0;
    if (state.activeFilter === "CONSENSUS") return (item.holders || 1) >= 2;
    return true;
  });

  const cAll = document.getElementById("countAll");
  if (cAll) cAll.innerText = guru.holdings.length;
  const cNew = document.getElementById("countNew");
  if (cNew) cNew.innerText = guru.holdings.filter(h => hasHoldingChange(h, "NEW")).length;
  const cAdd = document.getElementById("countAdd");
  if (cAdd) cAdd.innerText = guru.holdings.filter(h => hasHoldingChange(h, "ADD")).length;
  const cReduce = document.getElementById("countReduce");
  if (cReduce) cReduce.innerText = guru.holdings.filter(h => hasHoldingChange(h, "REDUCE")).length;
  const cConv = document.getElementById("countConviction");
  if (cConv) cConv.innerText = guru.holdings.filter(h => h.weight >= 5.0).length;

  CURRENT_FILTERED_ITEMS.sort((a, b) => {
    let valA = a[state.sortColumn];
    let valB = b[state.sortColumn];

    if (state.sortColumn === "action") {
      valA = a.change?.action || (a.changeCounts ? holdingChangeText(a) : null);
      valB = b.change?.action || (b.changeCounts ? holdingChangeText(b) : null);
    }

    if (valA == null || (typeof valA === "number" && !Number.isFinite(valA))) return valB == null || (typeof valB === "number" && !Number.isFinite(valB)) ? 0 : 1;
    if (valB == null || (typeof valB === "number" && !Number.isFinite(valB))) return -1;
    if (typeof valA === "string") {
      return state.sortDirection === "asc" ? valA.localeCompare(valB) : valB.localeCompare(valA);
    }
    return state.sortDirection === "asc" ? valA - valB : valB - valA;
  });

  if (!CURRENT_FILTERED_ITEMS.length) applyColumnVisibility();
  for (let page = 0; page < pageCount; page++) appendNextPageRows();
}

function appendNextPageRows() {
  const tbody = document.getElementById("tableBody");
  if (!tbody) return;

  const start = (CURRENT_PAGE_INDEX - 1) * PAGE_SIZE;
  const end = Math.min(start + PAGE_SIZE, CURRENT_FILTERED_ITEMS.length);
  if (start >= CURRENT_FILTERED_ITEMS.length) return;

  const chunk = CURRENT_FILTERED_ITEMS.slice(start, end);
  const fragment = document.createDocumentFragment();

  chunk.forEach(item => {
    const tr = document.createElement("tr");
    tr.onclick = () => openStockModal(item);

    const changeText = holdingChangeText(item);
    const changeBadge = item.changeCounts ? changeText.split(" · ")
      .map(part => `<span>${escapeHtml(part)}</span>`).join(" ") : escapeHtml(changeText);
    const comparable = item.change ? 1 : Object.values(item.changeCounts || {}).reduce((sum, count) => sum + count, 0);

    tr.innerHTML = `
      <td class="text-left">
        <div class="ticker-cell">
          <div>
            <div class="ticker-symbol">${escapeHtml(item.ticker)}</div>
            <div class="company-title">${escapeHtml(item.name)}</div>
          </div>
        </div>
      </td>
      <td class="col-sector text-left">${escapeHtml(item.sector)}</td>
      <td class="col-holders text-center">
        <span class="badge ${item.holders >= 5 ? 'fund-badge' : 'quarter-badge'}">
          ${escapeHtml(item.holdersDisplay || '1개사 보유')}
        </span>
      </td>
      <td class="col-holding-change text-center">
        <span class="action-badge ${escapeHtml(item.action)}">
          ${changeBadge}
        </span>
        <small class="form4-secondary">${comparable}/${item.holders ?? 1}곳 비교 가능</small>
        ${item.change ? `<small class="form4-secondary">${escapeHtml(holdingChangeDetail(item))}</small>` : ""}
      </td>
      <td class="col-shares text-right">${escapeHtml(item.shares)}</td>
      <td class="col-value text-right">${formatMoney(item.value)}</td>
      <td class="col-weight text-right">
        <strong>${item.weight}%</strong>
        <div class="weight-progress-bar">
          <div class="weight-progress-fill" style="width: ${Math.min(item.weight * 3, 100)}%"></div>
        </div>
      </td>
      <td class="col-filingUnitValue text-right" title="${hasPrice(item.filingUnitValue) ? escapeHtml(item.periodDate) : '동일한 기준일의 평가액과 수량이 필요합니다.'}">${escapeHtml(filingUnitValueLabel(item.filingUnitValue))}</td>
      <td class="col-curPrice text-right" title="${hasPrice(item.curPrice) ? escapeHtml(item.quoteAsOf) : ''}">${hasPrice(item.curPrice) ? priceLabel(item.curPrice) : '—'}</td>
    `;
    fragment.appendChild(tr);
  });

  tbody.appendChild(fragment);
  applyColumnVisibility();
  CURRENT_PAGE_INDEX++;
}

function applyColumnVisibility() {
  Object.keys(state.visibleColumns).forEach(col => {
    const isPriceColumn = col === 'filingUnitValue' || col === 'curPrice';
    const hasData = !isPriceColumn || CURRENT_FILTERED_ITEMS.some(item => hasPrice(item[col]));
    const setting = document.querySelector(`#colMenu input[data-col="${col}"]`)?.parentElement;
    if (setting) setting.style.display = hasData ? '' : 'none';
    const isVisible = state.visibleColumns[col] && hasData;
    const elements = document.querySelectorAll(`#holdingsTable .col-${col}`);
    elements.forEach(el => {
      el.style.display = isVisible ? "" : "none";
    });
  });
}

// 기능 1 & 기능 4: 확장 종목 상세 모달 (보유 운용사 전체 명단 + 1년 변천사)
function openStockModal(item) {
  const modal = document.getElementById("stockModal");
  if (!modal) return;
  ACTIVE_STOCK_ITEM = item;
  ACTIVE_STOCK_GURU_KEY = Object.keys(GURU_DATABASE).find(key => (GURU_DATABASE[key].holdings || []).includes(item)) || state.currentGuruKey;
  applyLivePricesToHoldings([item]);
  document.getElementById("modalTicker").innerText = item.ticker;
  document.getElementById("modalName").innerText = item.name;
  document.getElementById("modalSector").innerText = item.sector;
  renderStockQuote(item);

  document.getElementById("modalWeight").innerText = `${item.weight}%`;
  document.getElementById("modalVal").innerText = formatMoney(item.value);
  document.getElementById("modalShares").innerText = `${item.shares} 주`;
  document.getElementById("modalFilingUnitValueCard").hidden = !hasPrice(item.filingUnitValue);
  document.getElementById("modalFilingUnitValue").innerText = filingUnitValueLabel(item.filingUnitValue);
  document.getElementById("modalFilingUnitDate").innerText = item.periodDate || '';
  
  const elInsight = document.getElementById("modalInsightText");
  if (elInsight) elInsight.innerText = item.insight || "이 종목은 주요 운용사들의 포트폴리오에 편입된 핵심 자산입니다.";

  // 기능 4: 1년 비중 변천사 타임라인 렌더링
  renderStockHistoryTimeline(item);

  // 기능 1: 100대 운용사 중 이 종목을 보유한 전체 명단 추출 & 렌더링
  renderStockHoldersTable(item);

  // [NEW] 최근 경영진 내부자 거래 (Form 4) 교차 분석 렌더링
  renderModalInsiderCross(item);

  // 외부 파이낸스 링크 세팅
  const isMapped = !/^(CUSIP:|UNMAPPED:)/.test(item.baseTicker || item.ticker || "");
  let cleanTicker = (item.baseTicker || item.ticker || "").split(" ")[0].replace(/[^a-zA-Z0-9\-\.]/g, "");
  if (!cleanTicker || cleanTicker === "STOCK") {
    cleanTicker = (item.name || "").split(" ")[0].replace(/[^a-zA-Z0-9]/g, "");
  }

  const linkYahoo = document.getElementById("linkYahooFinance");
  if (linkYahoo) {
    const yTicker = cleanTicker.replace(".", "-");
    linkYahoo.hidden = !isMapped;
    linkYahoo.href = `https://finance.yahoo.com/quote/${yTicker}/`;
    linkYahoo.onclick = (e) => e.stopPropagation();
  }

  const linkGoogle = document.getElementById("linkGoogleFinance");
  if (linkGoogle) {
    linkGoogle.hidden = !isMapped;
    linkGoogle.href = `https://www.google.com/finance?q=${encodeURIComponent(cleanTicker)}`;
    linkGoogle.onclick = (e) => e.stopPropagation();
  }

  modal.classList.add("show");
}

function renderStockQuote(item) {
  const hasQuote = hasPrice(item.curPrice);
  document.getElementById('modalQuote').hidden = !hasQuote;
  document.getElementById('modalCurPrice').innerText = hasQuote ? priceLabel(item.curPrice) : '';
  document.getElementById('modalQuoteTime').innerText = hasQuote ? item.quoteAsOf : '';
}

function renderStockHistoryTimeline(item) {
  const container = document.getElementById("modalHistoryTimeline");
  if (!container) return;
  container.innerHTML = "";

  const notice = document.createElement('p');
  notice.className = 'history-unavailable';
  notice.textContent = item.change ? `${holdingChangeText(item)} · ${holdingChangeDetail(item)} · ${item.periodDate} ${item.rawShares.toLocaleString()}주` :
    item.changeCounts ? `운용사별 공시 보유 변화 · ${holdingChangeText(item)}` : '비교 가능한 직전 분기 공시 자료가 없습니다.';
  container.appendChild(notice);
}

function renderStockHoldersTable(item) {
  const tbody = document.getElementById("modalHoldersBody");
  const countEl = document.getElementById("modalHoldersCount");
  if (!tbody || !countEl) return;
  tbody.innerHTML = "";

  const security = holdingIdentity(item);
  const holders = [];

  Object.keys(GURU_DATABASE).forEach(guruKey => {
    if (guruKey === "__GRAND_TOTAL__" || guruKey === "__CUSTOM_GROUP__") return;
    const guru = GURU_DATABASE[guruKey];
    if (!guru || !guru.holdings) return;

    const holding = guru.holdings.find(h => holdingIdentity(h) === security);
    if (holding) holders.push({ guruKey, name: guru.name, holding });
  });

  holders.sort((a, b) => b.holding.weight - a.holding.weight);
  countEl.innerText = holders.length;

  if (holders.length === 0) {
    tbody.innerHTML = `<tr><td colspan="7" style="text-align:center; padding: 14px; color: var(--text-muted);">보유 정보가 없습니다.</td></tr>`;
    return;
  }

  const formatRate = new Intl.NumberFormat('ko-KR', { style: 'percent', signDisplay: 'exceptZero', maximumFractionDigits: 1 });
  holders.forEach(({ guruKey, name, holding }) => {
    const { change, periodDate, rawShares, value, weight } = holding;
    let previousQuantity = '—';
    let changeRate = '비교 자료 없음';
    if (change?.priorShares === null) {
      previousQuantity = '미보고';
      changeRate = '신규 공시';
    } else if (change) {
      const { priorShares, delta } = change;
      previousQuantity = `${priorShares.toLocaleString('ko-KR')}주`;
      changeRate = priorShares > 0 ? formatRate.format(delta / priorShares) : '산출 불가';
    }
    const tr = document.createElement("tr");
    tr.style.cursor = "pointer";
    tr.onclick = () => {
      ++insiderRequestId;
      document.getElementById("stockModal").classList.remove("show");
      selectGuru(guruKey);
    };
    tr.innerHTML = `
      <td><strong>${escapeHtml(name)}</strong></td>
      <td>${escapeHtml(periodDate || '—')}</td>
      <td class="text-right">${previousQuantity}</td>
      <td class="text-right">${rawShares.toLocaleString('ko-KR')}주</td>
      <td class="text-right">${changeRate}</td>
      <td class="text-right">${formatMoney(value)}</td>
      <td class="text-right text-green"><strong>${weight}%</strong></td>
    `;
    tbody.appendChild(tr);
  });
}

function setupEventListeners() {
  const btnGrand = document.getElementById("btnGrandTotal");
  if (btnGrand) {
    btnGrand.onclick = () => selectGuru("__GRAND_TOTAL__");
  }

  const btnCustom = document.getElementById("btnCustomGroup");
  if (btnCustom) {
    btnCustom.onclick = () => buildCustomGroupPortfolio();
  }

  const btnClose = document.getElementById("btnModalClose");
  if (btnClose) {
    btnClose.onclick = () => {
      ++insiderRequestId;
      document.getElementById("stockModal").classList.remove("show");
    };
  }



  document.querySelectorAll("#filterTabs .filter-tab").forEach(tab => {
    tab.onclick = () => {
      document.querySelectorAll("#filterTabs .filter-tab").forEach(button => {
        button.classList.toggle("active", button === tab);
        button.setAttribute("aria-pressed", String(button === tab));
      });
      state.activeFilter = tab.dataset.filter;
      renderTable();
    };
  });

  const searchInput = document.getElementById("searchInput");
  if (searchInput) {
    searchInput.oninput = (e) => {
      state.searchQuery = e.target.value;
      renderTable();
    };
  }

  const btnToggleCols = document.getElementById("btnToggleCols");
  const colMenu = document.getElementById("colMenu");
  if (btnToggleCols && colMenu) {
    btnToggleCols.onclick = (e) => {
      e.stopPropagation();
      colMenu.style.display = colMenu.style.display === "flex" ? "none" : "flex";
    };

    document.addEventListener("click", () => {
      colMenu.style.display = "none";
    });

    colMenu.querySelectorAll("input[type='checkbox']").forEach(chk => {
      chk.onchange = (e) => {
        const col = e.target.dataset.col;
        state.visibleColumns[col] = e.target.checked;
        applyColumnVisibility();
      };
    });
  }

  const sortHeaders = [...document.querySelectorAll("#holdingsTable th.sortable")];
  function showSortDirection() {
    const ascending = state.sortDirection === "asc";
    sortHeaders.forEach(th => {
      const direction = th.querySelector(".holdings-sort-direction");
      if (th.dataset.sort === state.sortColumn) {
        th.setAttribute("aria-sort", ascending ? "ascending" : "descending");
        direction.textContent = ascending ? "오름차순" : "내림차순";
      } else {
        th.removeAttribute("aria-sort");
        direction.textContent = "";
      }
    });
  }
  sortHeaders.forEach(th => {
    const heading = document.createElement("span");
    heading.className = "holdings-column-heading";
    const label = th.textContent.trim();
    const sortButton = document.createElement("button");
    sortButton.type = "button";
    sortButton.className = "holdings-sort-button";
    sortButton.textContent = label;
    const direction = document.createElement("small");
    direction.className = "holdings-sort-direction";
    direction.setAttribute("aria-hidden", "true");
    sortButton.append(direction);
    heading.append(sortButton);
    heading.insertAdjacentHTML("beforeend", macroHelpButton(th.dataset.columnHelp, label));
    th.replaceChildren(heading);
    th.onclick = (event) => {
      if (event.target.closest(".macro-help-button")) return;
      const col = th.dataset.sort;
      if (state.sortColumn === col) {
        state.sortDirection = state.sortDirection === "asc" ? "desc" : "asc";
      } else {
        state.sortColumn = col;
        state.sortDirection = "desc";
      }
      showSortDirection();
      renderTable();
    };
  });
  showSortDirection();

  const btnExport = document.getElementById("btnExportCsv");
  if (btnExport) {
    btnExport.onclick = () => {
      const guru = GURU_DATABASE[state.currentGuruKey];
      if (!SEC_DISPLAY || !guru?.holdings) return;
      
      const csvContent = buildPartialCsv(guru);
      const blob = new Blob([csvContent], { type: "text/csv;charset=utf-8;" });
      const link = document.createElement("a");
      link.href = URL.createObjectURL(blob);
      link.download = `Alpha13F_${guru.name.replace(/\s+/g, '_')}_Portfolio.csv`;
      link.click();
    };
  }

  const btnLogin = document.getElementById("btnGoogleLogin");
  if (btnLogin) btnLogin.onclick = () => loginWithGoogle();

  const btnLogout = document.getElementById("btnLogout");
  if (btnLogout) btnLogout.onclick = () => logout();

  document.getElementById("btnWatchLogin").onclick = loginWithGoogle;
  document.getElementById("watchSearch").oninput = renderWatchSearch;
  document.getElementById("btnWatchToggle").onclick = toggleWatchCompany;
  for (const header of document.querySelectorAll("#watchComparisonCard [data-watch-sort]")) {
    header.querySelector("button").onclick = () => {
      const key = header.dataset.watchSort;
      watchComparison.direction = watchComparison.sort === key ? -watchComparison.direction : key === "ticker" ? 1 : -1;
      watchComparison.sort = key;
      renderWatchComparison();
    };
  }
  document.getElementById("btnWatchRecentAll").onclick = () => setWatchRecentFilter("", false, "all");
  document.getElementById("btnWatchRecentUnread").onclick = () => setWatchRecentFilter(watchRecentFilter, !watchRecentUnread);
  document.querySelectorAll("#watchRecentHouseFilter [data-watch-house-side]").forEach(button => {
    button.onclick = () => {
      watchRecentHouseAction = button.dataset.watchHouseSide;
      renderWatchRecentList(false);
    };
  });
  document.querySelectorAll("#watchHouseTradeFilter [data-watch-house-side]").forEach(button => {
    button.onclick = () => {
      watchHouseAction = button.dataset.watchHouseSide;
      if (watchlist.selected && congressSnapshot) renderWatchHouse(watchCompany(watchlist.selected), congressSnapshot);
    };
  });
  document.getElementById("watchContent").onclick = event => {
    const read = event.target.closest("[data-watch-read]");
    if (read) {
      markWatchFilingRead(read.dataset.watchRead);
      return;
    }
    const filingFilter = event.target.closest("[data-watch-recent-filter]");
    if (filingFilter) {
      setWatchRecentFilter(filingFilter.dataset.watchRecentFilter, false, "all");
      return;
    }
    const key = event.target.closest("[data-watch-company]")?.dataset.watchCompany;
    if (key) {
      selectWatchCompany(key);
      document.getElementById("watchCompanyTitle").focus();
    }
  };

  // SEC 공식 공시 모드 선택 리스트 클릭 이벤트 (원클릭 전환)
  document.querySelectorAll(".filing-mode-item").forEach(btn => {
    btn.onclick = () => {
      const mode = btn.dataset.mode;
      if (mode) {
        switchFilingMode(mode);
      }
    };
  });

  // 하위 호환용 레거시 셀렉터 이벤트
  const filingSelector = document.getElementById("filingSelector");
  if (filingSelector) {
    filingSelector.onchange = (e) => {
      switchFilingMode(e.target.value);
    };
  }

  document.getElementById("btnCongressHelp").onclick = () => {
    document.getElementById("congressHelp").showModal();
  };
  document.querySelectorAll("#congressTabs [data-congress]").forEach(button => {
    button.onclick = () => {
      congressTab = button.dataset.congress;
      congressLimit = 40;
      renderCongress();
    };
  });
  document.querySelectorAll("#congressTradeFilter [data-congress-action]").forEach(button => {
    button.onclick = () => {
      congressAction = button.dataset.congressAction;
      congressLimit = 40;
      renderCongress();
    };
  });
  document.getElementById("congressTickerSummary").onclick = event => {
    const button = event.target.closest("[data-congress-ticker]");
    if (!button) return;
    congressTicker = button.dataset.congressTicker;
    if (congressTicker) document.getElementById("congressSearch").value = "";
    congressLimit = 40;
    renderCongress();
  };
  document.getElementById("congressUnparsed").onclick = event => {
    const button = event.currentTarget;
    button.setAttribute("aria-pressed", String(button.getAttribute("aria-pressed") !== "true"));
    congressLimit = 40;
    renderCongress();
  };
  document.getElementById("congressSearch").oninput = () => {
    congressLimit = 40;
    renderCongress();
  };
  document.getElementById("btnCongressMore").onclick = () => {
    congressLimit += 40;
    renderCongress();
  };

  // Form 4 전용 필터 탭
  document.querySelectorAll("#f4FilterTabs .filter-tab").forEach(tab => {
    tab.onclick = () => {
      state.f4Filter = tab.dataset.f4filter;
      loadAndRenderForm4();
    };
  });
  document.querySelectorAll("#f4PeriodTabs [data-f4period]").forEach(button => {
    button.onclick = () => {
      state.f4Period = button.dataset.f4period;
      loadAndRenderForm4();
    };
  });

  // Form 4 검색바
  const f4Search = document.getElementById("f4SearchInput");
  if (f4Search) {
    f4Search.oninput = (e) => {
      state.f4Query = e.target.value.trim().toLowerCase();
      renderForm4Table();
    };
  }
  const f4More = document.getElementById("btnF4More");
  if (f4More) f4More.onclick = appendNextF4PageRows;

  // 13D 전용 필터 탭
  document.querySelectorAll("#d13FilterTabs .filter-tab").forEach(tab => {
    tab.onclick = () => {
      document.querySelectorAll("#d13FilterTabs .filter-tab").forEach(t => t.classList.remove("active"));
      tab.classList.add("active");
      state.d13Filter = tab.dataset.d13filter;
      render13DTable();
    };
  });

  // 13D 검색바
  const d13Search = document.getElementById("d13SearchInput");
  if (d13Search) {
    d13Search.oninput = (e) => {
      state.d13Query = e.target.value.trim().toLowerCase();
      render13DTable();
    };
  }

  // 내부자 거래 모달 닫기 이벤트
  const btnCloseInsider = document.getElementById("btnInsiderModalClose");
  if (btnCloseInsider) {
    btnCloseInsider.onclick = () => closeInsiderModal();
  }

  const insiderModal = document.getElementById("insiderModal");
  if (insiderModal) {
    insiderModal.onclick = (e) => {
      if (e.target === insiderModal) closeInsiderModal();
    };
  }

  // 거시경제 펄스 바 & 모달 이벤트
  const pulseBar = document.getElementById("macroPulseBar");
  if (pulseBar) {
    pulseBar.onclick = (event) => {
      if (!event.target.closest(".macro-help-button")) openMacroModal();
    };
  }
  setupMacroHelp();

  const btnCloseMacro = document.getElementById("btnMacroModalClose");
  if (btnCloseMacro) {
    btnCloseMacro.onclick = () => closeMacroModal();
  }

  const macroModal = document.getElementById("macroModal");
  if (macroModal) {
    macroModal.onclick = (e) => {
      if (e.target === macroModal) closeMacroModal();
    };
  }

  // 거시경제 캘린더 필터 탭 이벤트
  document.querySelectorAll("#macroCalFilterWrap .filter-tab").forEach(tab => {
    tab.onclick = () => {
      document.querySelectorAll("#macroCalFilterWrap .filter-tab").forEach(t => t.classList.remove("active"));
      tab.classList.add("active");
      state.macroCalFilter = tab.dataset.calfilter;
      renderMacroCalendar();
    };
  });

  window.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && !e.defaultPrevented) {
      closeInsiderModal();
      closeMacroModal();
    }
  });

  // 13F 및 Form 4 무한 스크롤(Infinite Scroll) 통합 핸들러
  const handleTableInfiniteScroll = () => {
    const mc = document.querySelector(".main-content");
    const isBottom = mc 
      ? (mc.scrollTop + mc.clientHeight >= mc.scrollHeight - 400)
      : (window.innerHeight + window.scrollY >= document.body.offsetHeight - 400);

    if (isBottom) {
      if (state.currentFilingType === "13F") {
        appendNextPageRows();
      } else if (state.currentFilingType === "FORM4") {
        appendNextF4PageRows();
      }
    }
  };

  const mainContentEl = document.querySelector(".main-content");
  if (mainContentEl) {
    mainContentEl.addEventListener("scroll", handleTableInfiniteScroll);
  }
  window.addEventListener("scroll", handleTableInfiniteScroll);
}

// ==============================================================================
// SEC Multi-Filing Suite Engine (Form 13F / Form 4 / Schedule 13D / 13G)
// ==============================================================================

let FORM4_DATA = [];
let form4Snapshot = null;
let recentForm4Snapshot = null;
let form4Load = null;
let FILING_13D_DATA = null;
let schedule13DLoad = null;
let congressSnapshot = null;
let congressLoad = null;
let congressTab = "ptr";
let congressAction = "all";
let congressTicker = "";
let congressLimit = 40;

state.currentFilingType = "MACRO";
state.f4Filter = "DIRECT";
state.f4Period = "all";
state.f4Query = "";
state.d13Filter = "ALL";
state.d13Query = "";
state.selectedF4Issuer = null;
state.isF4FavGroupActive = false;
state.f4SidebarSearchQuery = "";
try {
  const saved = JSON.parse(localStorage.getItem("alpha13f_f4_fav_tickers"));
  state.f4FavCompanies = Array.isArray(saved) ? saved.filter(key => typeof key === "string" && key.trim()) : [];
} catch {
  state.f4FavCompanies = [];
}

function saveF4Favs() {
  localStorage.setItem("alpha13f_f4_fav_tickers", JSON.stringify(state.f4FavCompanies));
}

async function switchFilingMode(filingType) {
  state.currentFilingType = filingType;
  if (filingType !== "WATCHLIST") stopWatchFilingReads();

  // 사이드바 공시 모드 리스트 활성화 상태 UI 동기화
  document.querySelectorAll(".filing-mode-item").forEach(btn => {
    const isActive = (btn.dataset.mode === filingType);
    btn.classList.toggle("active", isActive);
    btn.setAttribute("aria-selected", isActive ? "true" : "false");
  });

  // 모바일 하단 플로팅 네비게이션 바 동기화
  const bottomNav = document.getElementById("mobileBottomNav");
  if (bottomNav) {
    bottomNav.querySelectorAll(".mobile-nav-item[data-mode]").forEach(btn => {
      btn.classList.toggle("active", btn.dataset.mode === filingType);
    });
  }

  // 모바일 상단 퀵 헤더 타이틀 동기화
  const mobileBrandH2 = document.querySelector(".mobile-brand-title h2");
  if (mobileBrandH2) {
    if (filingType === "13F") mobileBrandH2.innerHTML = 'ALPHA <span>13F</span>';
    else if (filingType === "FORM4") mobileBrandH2.innerHTML = 'ALPHA <span>INSIDER</span>';
    else if (filingType === "CONGRESS") mobileBrandH2.textContent = '미국 의회 공시';
    else if (filingType === "WATCHLIST") mobileBrandH2.textContent = '관심 기업';
    else if (filingType === "13D") mobileBrandH2.innerHTML = 'ALPHA <span>13D</span>';
    else if (filingType === "13G") mobileBrandH2.innerHTML = 'ALPHA <span>13G</span>';
    else if (filingType === "MACRO") mobileBrandH2.innerHTML = 'ALPHA <span>MACRO</span>';
  }

  // 하위 호환용 숨김 셀렉트 값 동기화
  const legacySel = document.getElementById("filingSelector");
  if (legacySel && legacySel.value !== filingType) {
    legacySel.value = filingType;
  }
  
  const brandTitle = document.getElementById("brandTitle");
  const brandSubtitle = document.getElementById("brandSubtitle");
  const headerName = document.getElementById("currentGuruName");
  const headerFund = document.getElementById("currentFundName");
  const headerQuarter = document.getElementById("currentQuarter");
  const headerDesc = document.getElementById("currentGuruDesc");
  const sidebarSource = document.getElementById("sidebarDataSource");
  if (sidebarSource) sidebarSource.textContent = filingType === "MACRO" ? "미국 거시경제 데이터" :
    filingType === "CONGRESS" ? "미 하원 공식 공시 데이터" :
    filingType === "WATCHLIST" ? "SEC · 미 하원 공시 데이터" : "SEC 공식 공시 데이터";
  if (headerQuarter) headerQuarter.title = {
    MACRO: "연준·BLS·FRED 발표 일정",
    CONGRESS: "하원 사무처 금융 공시",
    WATCHLIST: "미국 거래소 상장 목록",
    "13F": "SEC Form 13F 분기 말일 기준 보유 현황",
    FORM4: "Form 4 공시일",
    "13D": "Schedule 13D 최초 신고 기한",
    "13G": "Schedule 13G 신고자 유형별 요건"
  }[filingType] || "";

  const ctrl13F = document.getElementById("sidebarControls13F");
  const ctrlF4 = document.getElementById("sidebarControlsForm4");

  const main = document.querySelector(".main-content");
  if (main) main.dataset.filingMode = filingType;

  const filingHelp = document.getElementById("filingHelpButton");
  if (filingHelp) {
    const topic = HELP_TOPICS[filingType];
    filingHelp.hidden = !topic;
    filingHelp.dataset.macroHelp = filingType;
    if (topic) filingHelp.setAttribute("aria-label", `${topic[0]} 설명`);
  }

  const v13F = document.getElementById("view13F");
  const vF4 = document.getElementById("viewForm4");
  const v13D = document.getElementById("view13D");
  const vMacro = document.getElementById("viewMacro");
  const vCongress = document.getElementById("viewCongress");
  const vWatchlist = document.getElementById("viewWatchlist");

  if (v13F) v13F.style.display = "none";
  if (vF4) vF4.style.display = "none";
  if (v13D) v13D.style.display = "none";
  if (vMacro) vMacro.style.display = "none";
  if (vCongress) vCongress.style.display = "none";
  if (vWatchlist) vWatchlist.style.display = "none";

  if (filingType === "13F") {
    if (brandTitle) brandTitle.innerHTML = 'ALPHA <span>13F</span>';
    if (brandSubtitle) brandSubtitle.innerText = '운용사 포트폴리오 분석';
    if (ctrl13F) ctrl13F.style.display = "flex";
    if (ctrlF4) ctrlF4.style.display = "none";
    if (v13F) v13F.style.display = "flex";
    if (SEC_DISPLAY) {
      selectGuru(state.currentGuruKey || "__GRAND_TOTAL__");
    } else {
      if (headerName) headerName.innerText = "Form 13F 기관 보유 현황";
      if (headerFund) headerFund.innerText = "SEC Form 13F";
      if (headerQuarter) headerQuarter.innerText = "공시 검증";
      if (headerDesc) headerDesc.innerText = "";
      await loadRealSecData();
    }
  } else if (filingType === "FORM4") {
    if (brandTitle) brandTitle.innerHTML = 'ALPHA <span>INSIDER</span>';
    if (brandSubtitle) brandSubtitle.innerText = '내부자 거래 공시 (Form 4)';
    if (headerName) headerName.innerText = 'Form 4 내부자 거래';
    if (headerFund) headerFund.innerText = 'SEC Form 4';
    if (headerQuarter) headerQuarter.innerText = '거래 내역';
    if (headerDesc) headerDesc.innerText = '거래일과 공시일을 함께 확인할 수 있습니다.';
    if (ctrl13F) ctrl13F.style.display = "none";
    if (ctrlF4) ctrlF4.style.display = "flex";
    if (vF4) vF4.style.display = "flex";
    if (CURRENT_USER) loadWatchCompanies();
    await loadAndRenderForm4();
  } else if (filingType === "WATCHLIST") {
    if (brandTitle) brandTitle.textContent = "ALPHA13F";
    if (brandSubtitle) brandSubtitle.textContent = "기업별 공시 모아보기";
    if (headerName) headerName.textContent = "관심 기업";
    if (headerFund) headerFund.textContent = "SEC · 미국 하원";
    if (headerQuarter) headerQuarter.textContent = "미국 상장 종목";
    if (headerDesc) headerDesc.textContent = "관심 종목의 기관 보유, 내부자 직접 매수, 하원 매매 공시를 한곳에서 봅니다.";
    if (ctrl13F) ctrl13F.style.display = "none";
    if (ctrlF4) ctrlF4.style.display = "none";
    if (vWatchlist) vWatchlist.style.display = "flex";
    if (CURRENT_USER && watchlist.selected && (!recentForm4Snapshot || !congressSnapshot || !SEC_DISPLAY || !MARKET_SYMBOLS)) {
      selectWatchCompany(watchlist.selected);
    } else {
      renderWatchlist();
    }
    if (CURRENT_USER) loadWatchCompanies();
  } else if (filingType === "CONGRESS") {
    if (brandTitle) brandTitle.innerHTML = 'ALPHA <span>US</span>';
    if (brandSubtitle) brandSubtitle.innerText = '미국 의회 금융 공시';
    if (headerName) headerName.innerText = '미국 의회 금융 공시';
    if (headerFund) headerFund.innerText = '연방 하원의원 매매 및 연례 보유';
    if (headerQuarter) headerQuarter.innerText = '미 하원 사무처';
    if (headerDesc) headerDesc.innerText = '신고 의원과 자산 소유자를 구분하고, 거래일과 공시일을 함께 표시합니다.';
    if (ctrl13F) ctrl13F.style.display = "none";
    if (ctrlF4) ctrlF4.style.display = "none";
    if (vCongress) vCongress.style.display = "flex";
    await loadAndRenderCongress();
  } else if (filingType === "13D") {
    if (brandTitle) brandTitle.innerHTML = 'ALPHA <span>13D</span>';
    if (brandSubtitle) brandSubtitle.innerText = '대량 지분 보유 및 목적 공시 (Schedule 13D)';
    if (headerName) headerName.innerText = 'Schedule 13D 대량 보유 공시';
    if (headerFund) headerFund.innerText = '지분 5% 초과 보유';
    if (headerQuarter) headerQuarter.innerText = '최초 신고 · 통상 5영업일 이내';
    if (headerDesc) headerDesc.innerText = '추적 중인 12개 투자자 그룹의 2026년 이후 신고와 이전 보관분을 표시합니다. 정정 공시도 포함합니다.';
    if (ctrl13F) ctrl13F.style.display = "flex";
    if (ctrlF4) ctrlF4.style.display = "none";
    if (v13D) v13D.style.display = "flex";
    state.d13Filter = "13D";
    const tab13D = document.querySelector('[data-d13filter="13D"]');
    if (tab13D) {
      document.querySelectorAll("#d13FilterTabs .filter-tab").forEach(t => t.classList.remove("active"));
      tab13D.classList.add("active");
    }
    await loadAndRender13D();
  } else if (filingType === "13G") {
    if (brandTitle) brandTitle.innerHTML = 'ALPHA <span>13G</span>';
    if (brandSubtitle) brandSubtitle.innerText = '단순 대량 보유 5% 공시 (Schedule 13G)';
    if (headerName) headerName.innerText = 'Schedule 13G 단순 대량 보유 공시';
    if (headerFund) headerFund.innerText = '간소화된 대량 보유 공시';
    if (headerQuarter) headerQuarter.innerText = '신고자 유형별 요건 적용';
    if (headerDesc) headerDesc.innerText = '추적 중인 12개 투자자 그룹의 2026년 이후 신고와 이전 보관분을 표시합니다. 정정 공시도 포함합니다.';
    if (ctrl13F) ctrl13F.style.display = "flex";
    if (ctrlF4) ctrlF4.style.display = "none";
    if (v13D) v13D.style.display = "flex";
    state.d13Filter = "13G";
    const tab13G = document.querySelector('[data-d13filter="13G"]');
    if (tab13G) {
      document.querySelectorAll("#d13FilterTabs .filter-tab").forEach(t => t.classList.remove("active"));
      tab13G.classList.add("active");
    }
    await loadAndRender13D();
  } else if (filingType === "MACRO") {
    if (brandTitle) brandTitle.innerHTML = 'ALPHA <span>MACRO</span>';
    if (brandSubtitle) brandSubtitle.innerText = '거시경제 나침반';
    if (headerName) headerName.innerText = 'Macro Compass';
    if (headerFund) headerFund.innerText = '거시경제 나침반';
    if (headerQuarter) headerQuarter.innerText = '미국 주요 지표';
    if (headerDesc) headerDesc.innerText = '미국 금리, 물가, 고용과 다음 주요 발표 일정을 한눈에 확인합니다.';
    if (ctrl13F) ctrl13F.style.display = "none";
    if (ctrlF4) ctrlF4.style.display = "none";
    if (vMacro) vMacro.style.display = "block";
    await loadAndRenderMacro();
  }
}

const congressAssets = { ST: "주식", EF: "ETF", OP: "옵션" };
const congressActions = { P: "매수", S: "매도", "S (partial)": "일부 매도", E: "교환" };
const congressActionFilters = { P: ["P"], S: ["S", "S (partial)"] };
const congressOwners = { SP: "배우자", JT: "공동", DC: "부양 자녀", SELF: "본인" };
const congressStates = {
  AL: "앨라배마", AK: "알래스카", AZ: "애리조나", AR: "아칸소", CA: "캘리포니아",
  CO: "콜로라도", CT: "코네티컷", DE: "델라웨어", FL: "플로리다", GA: "조지아",
  HI: "하와이", ID: "아이다호", IL: "일리노이", IN: "인디애나", IA: "아이오와",
  KS: "캔자스", KY: "켄터키", LA: "루이지애나", ME: "메인", MD: "메릴랜드",
  MA: "매사추세츠", MI: "미시간", MN: "미네소타", MS: "미시시피", MO: "미주리",
  MT: "몬태나", NE: "네브래스카", NV: "네바다", NH: "뉴햄프셔", NJ: "뉴저지",
  NM: "뉴멕시코", NY: "뉴욕", NC: "노스캐롤라이나", ND: "노스다코타", OH: "오하이오",
  OK: "오클라호마", OR: "오리건", PA: "펜실베이니아", RI: "로드아일랜드", SC: "사우스캐롤라이나",
  SD: "사우스다코타", TN: "테네시", TX: "텍사스", UT: "유타", VT: "버몬트",
  VA: "버지니아", WA: "워싱턴주", WV: "웨스트버지니아", WI: "위스콘신", WY: "와이오밍",
  DC: "워싱턴 D.C.", AS: "미국령 사모아", GU: "괌", MP: "북마리아나 제도", PR: "푸에르토리코", VI: "미국령 버진아일랜드"
};

function congressDistrictLabel(code) {
  const stateName = congressStates[code.slice(0, 2)];
  const district = Number(code.slice(2));
  return stateName ? (district ? `${stateName} 제${district}선거구` : `${stateName} 전역`) : code;
}

function congressShareLabel(shares) {
  const [whole, fraction] = shares.split(".");
  const grouped = BigInt(whole).toLocaleString("ko-KR");
  return `${grouped}${fraction === undefined ? "" : "." + fraction}주`;
}

function congressFilingLag(traded, filed) {
  const days = (Date.parse(filed) - Date.parse(traded)) / 86400000;
  return Number.isInteger(days) && days >= 0 ? days : null;
}

function summarizeCongressTickers(filings, through) {
  const end = Date.parse(through);
  if (!Number.isFinite(end)) return { from: "", tickers: [] };
  const from = new Date(end - 29 * 86400000).toISOString().slice(0, 10);
  const tickers = new Map();
  for (const filing of filings) {
    if (filing.kind !== "ptr" || filing.filed < from || filing.filed > through) continue;
    const reporter = `${filing.district}:${filing.name.trim().toLowerCase()}`;
    for (const row of filing.rows) {
      if (!["New", "스캔 원문 확인", "스캔 판독"].includes(row.status) || row.assetType !== "ST" || !row.ticker.trim() || row.action === "E") continue;
      const ticker = row.ticker.trim().toUpperCase();
      if (!tickers.has(ticker)) tickers.set(ticker, { buy: new Set(), sell: new Set() });
      const counts = tickers.get(ticker);
      (row.action === "P" ? counts.buy : counts.sell).add(reporter);
    }
  }
  const counts = [...tickers].map(([ticker, sides]) => ({
    ticker, buy: sides.buy.size, sell: sides.sell.size
  }));
  counts.sort((a, b) => (b.buy + b.sell) - (a.buy + a.sell) || a.ticker.localeCompare(b.ticker));
  return { from, tickers: counts };
}

function renderCongressTickerSummary(snapshot) {
  const { from, tickers } = summarizeCongressTickers(snapshot.filings, snapshot.asOf);
  document.getElementById("congressTickerScope").textContent = from
    ? `${from}~${snapshot.asOf} 제출 기준 · 티커가 있는 주식의 신규 신고 · 매수·매도별 의원 중복 제외`
    : "집계 기간을 확인할 수 없습니다.";
  const cards = tickers.map(({ ticker, buy, sell }) =>
    `<button type="button" class="congress-ticker" data-congress-ticker="${escapeHtml(ticker)}" aria-controls="congressRows" aria-pressed="false">
      <strong>${escapeHtml(ticker)}</strong><span>매수 ${buy}명 · 매도 ${sell}명</span>
    </button>`);
  document.getElementById("congressTickerList").innerHTML = cards.slice(0, 6).join("") ||
    '<p class="card-sub">최근 30일에 집계할 신고가 없습니다.</p>';
  const more = document.getElementById("congressTickerMore");
  more.hidden = cards.length <= 6;
  more.querySelector("summary").textContent = `나머지 ${cards.length - 6}개 종목 보기`;
  more.querySelector(".congress-ticker-extra").innerHTML = cards.slice(6).join("");
}

function validateCongressSnapshot(payload) {
  const isDate = value => typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value);
  return payload?.schemaVersion === 1 && isDate(payload.asOf) && isDate(payload.ptrFrom) &&
    payload.ptrFrom <= payload.asOf && Number.isInteger(payload.annualYear) &&
    Array.isArray(payload.filings) && payload.filings.length > 0 && payload.filings.every(filing =>
      filing && /^(ptr|annual)$/.test(filing.kind) && typeof filing.id === "string" &&
      /^[0-9]{4,10}$/.test(filing.id) && Number.isInteger(filing.year) &&
      isDate(filing.filed) && typeof filing.name === "string" && /^[A-Z]{2}\d{2}$/.test(filing.district) &&
      typeof filing.parsed === "boolean" && Array.isArray(filing.rows) && filing.rows.every(row =>
        row && Object.hasOwn(congressAssets, row.assetType) &&
        ["asset", "ticker", "owner", "value"].every(key => typeof row[key] === "string") &&
        (row.shares === undefined || (filing.kind === "ptr" && ["ST", "EF"].includes(row.assetType) &&
          ["P", "S", "S (partial)"].includes(row.action) && typeof row.shares === "string" &&
          /^(?:[1-9][0-9]*(?:\.[0-9]+)?|0\.[0-9]*[1-9][0-9]*)$/.test(row.shares))) &&
        (filing.kind === "annual" || (isDate(row.traded) && Object.hasOwn(congressActions, row.action) &&
          typeof row.status === "string"))));
}

async function loadCongressSnapshot() {
  if (congressSnapshot) return congressSnapshot;
  if (!congressLoad) {
    const file = "latest_congress_house.json";
    congressLoad = Promise.all([
      loadDashboardSnapshot(file, 8000, validateCongressSnapshot),
      loadRefreshedSnapshot(file, validateCongressSnapshot)
    ]).then(([bundled, refreshed]) => {
      congressSnapshot = refreshed && (!bundled || refreshed.asOf >= bundled.asOf) ? refreshed : bundled;
      return congressSnapshot;
    }).finally(() => { congressLoad = null; });
  }
  return congressLoad;
}

async function loadAndRenderCongress() {
  if (!congressSnapshot) renderCongress();
  const snapshot = await loadCongressSnapshot();
  if (state.currentFilingType !== "CONGRESS") return;
  if (snapshot) renderCongressTickerSummary(snapshot);
  renderCongress();
}

function renderCongress() {
  const tab = congressTab;
  const isDocuments = tab === "documents";
  const unparsedFilter = document.getElementById("congressUnparsed");
  unparsedFilter.hidden = !isDocuments;
  const unresolvedOnly = isDocuments && unparsedFilter.getAttribute("aria-pressed") === "true";
  unparsedFilter.textContent = unresolvedOnly ? "전체 문서 보기" : "판독 미완료만 보기";
  const isTrade = tab === "ptr";
  const tickerSummary = document.getElementById("congressTickerSummary");
  tickerSummary.hidden = !isTrade || !congressSnapshot;
  tickerSummary.querySelectorAll("[data-congress-ticker]").forEach(button => {
    button.setAttribute("aria-pressed", String(button.dataset.congressTicker === congressTicker));
  });
  const actionFilter = document.getElementById("congressTradeFilter");
  actionFilter.hidden = !isTrade;
  actionFilter.querySelectorAll("[data-congress-action]").forEach(button => {
    const active = button.dataset.congressAction === congressAction;
    button.classList.toggle("active", active);
    button.setAttribute("aria-pressed", String(active));
  });
  const allowedActions = isTrade ? congressActionFilters[congressAction] : undefined;
  const search = document.getElementById("congressSearch");
  search.placeholder = isDocuments ? "의원, 지역구 검색" : "의원, 티커, 자산 검색";
  const query = search.value.trim().toLowerCase();
  document.querySelectorAll("#congressTabs [data-congress]").forEach(button => {
    const active = button.dataset.congress === tab;
    button.classList.toggle("active", active);
    button.setAttribute("aria-pressed", String(active));
  });

  const status = document.getElementById("congressStatus");
  const scope = document.getElementById("congressScope");
  const header = document.getElementById("congressColumns");
  const body = document.getElementById("congressRows");
  const more = document.getElementById("btnCongressMore");
  if (!congressSnapshot) {
    status.textContent = congressLoad ? "하원 공시를 불러오는 중…" : "하원 공시를 불러오지 못했습니다. 위 공식 조회에서 확인할 수 있습니다.";
    scope.textContent = "";
    header.replaceChildren();
    body.replaceChildren();
    more.hidden = true;
    return;
  }

  const { filings, asOf, ptrFrom, annualYear } = congressSnapshot;
  const matches = (filing, row) =>
    [filing.name, filing.district, congressDistrictLabel(filing.district), row?.ticker, row?.asset]
      .some(value => value?.toLowerCase().includes(query));
  const entries = isDocuments ? filings.filter(filing => (!unresolvedOnly || !filing.parsed || filing.partial) && matches(filing)).map(filing => ({ filing })) :
    filings.filter(filing => filing.kind === tab).flatMap(filing =>
      filing.rows.filter(row => row.status !== "Deleted" && (!allowedActions || allowedActions.includes(row.action)) &&
        (!isTrade || !congressTicker || row.ticker.trim().toUpperCase() === congressTicker) &&
        matches(filing, row)).map(row => ({ filing, row })));
  if (isTrade) entries.sort((a, b) => b.filing.filed.localeCompare(a.filing.filed) || b.row.traded.localeCompare(a.row.traded));
  scope.textContent = isDocuments
    ? `매매 공시 ${ptrFrom}~${asOf} · 연례 보유 ${annualYear}년분 · 표로 옮기기 어려운 문서도 포함합니다.`
    : isTrade
      ? `공시일 ${ptrFrom}~${asOf} · 주식·ETF·옵션 · 정정 및 별도로 신고된 거래는 각각 표시합니다.`
      : `${annualYear}년 연례 보고서의 주식·ETF·옵션 · 보고 연도 기준이며 현재 보유는 달라질 수 있습니다.`;
  const resultCount = entries.length ? `${Math.min(congressLimit, entries.length).toLocaleString()} / ${entries.length.toLocaleString()}${isDocuments ? "개 문서" : "건"} 표시`
    : "검색 조건에 맞는 공시가 없습니다.";
  status.textContent = isTrade && congressTicker ? `${congressTicker} · ${resultCount}` : resultCount;

  const incomplete = filings.filter(f => (isDocuments || f.kind === tab) && (!f.parsed || f.partial)).length;
  if (incomplete && !unresolvedOnly) status.textContent += ` · ${incomplete}개 문서는 판독이 끝나지 않았습니다. 공시 문서에서 원문을 확인하세요.`;

  const labels = isDocuments ? ["신고 의원", "공시 종류", "공시일", "하원 원문"] :
    isTrade ? ["거래 자산", "신고 의원", "소유자", "거래 유형", "거래일 / 공시일", "신고 금액 구간", "하원 원문"] :
      ["보유 자산", "신고 의원", "소유자", "신고 평가액 구간", "공시일", "하원 원문"];
  header.innerHTML = labels.map(label => `<th scope="col" role="columnheader">${label}</th>`).join("");
  const secondary = value => `<small class="form4-secondary">${escapeHtml(value)}</small>`;
  body.innerHTML = entries.slice(0, congressLimit).map(({ filing, row }) => {
    const folder = filing.kind === "ptr" ? "ptr-pdfs" : "financial-pdfs";
    const url = `https://disclosures-clerk.house.gov/public_disc/${folder}/${filing.year}/${filing.id}.pdf`;
    const page = Number.isSafeInteger(row?.sourcePage) && row.sourcePage > 0 ? "#page=" + row.sourcePage : "";
    const source = `<a class="congress-link" href="${url}${page}" target="_blank" rel="noopener noreferrer">PDF 원문</a>`;
    const person = `<strong>${escapeHtml(filing.name)}</strong><small class="form4-secondary" title="${escapeHtml(filing.district)}">${escapeHtml(congressDistrictLabel(filing.district))}</small>`;
    const assetDetails = row ? congressAssets[row.assetType] +
      (isTrade && row.shares ? ` · 신고 수량 ${congressShareLabel(row.shares)}` : "") : "";
    const asset = row ? `${row.ticker ? `<strong>${escapeHtml(row.ticker)}</strong> ` : ""}${escapeHtml(row.asset)}${secondary(assetDetails)}` : "";
    const owner = row && Object.hasOwn(congressOwners, row.owner) ? congressOwners[row.owner] : "표기 없음";
    const value = row ? ({ None: "신고 평가액 없음", "N/A": "해당 없음" }[row.value] || escapeHtml(row.value)) : "";
    const lag = isTrade ? congressFilingLag(row.traded, filing.filed) : null;
    const lagLabel = lag === null ? "" : secondary(lag === 0 ? "당일 제출" : `제출까지 ${lag}일`);
    const cells = isDocuments
      ? [person, filing.kind === "ptr" ? "매매 공시" : `${filing.year}년 연례 보고서`, escapeHtml(filing.filed), source + (filing.partial ? secondary("일부 판독") : !filing.parsed ? secondary(filing.extraction === "ambiguous_security" ? "증권 종류 미확정" : "원문 확인 필요") : "")]
      : isTrade
        ? [asset, person, owner, congressActions[row.action] + (row.status === "New" ? "" : secondary(row.status === "Amended" ? "정정" : row.status)),
          escapeHtml(row.traded) + secondary(`공시 ${filing.filed}`) + lagLabel, value, source]
        : [asset, person, owner, value, escapeHtml(filing.filed), source + (filing.partial ? secondary("일부 판독") : !filing.parsed ? secondary(filing.extraction === "ambiguous_security" ? "증권 종류 미확정" : "원문 확인 필요") : "")];
    return `<tr role="row">${cells.map((cell, index) => `<td role="cell" ${index === 0 ? 'class="form4-wide"' : ""} data-label="${labels[index]}">${cell}</td>`).join("")}</tr>`;
  }).join("");
  more.hidden = entries.length <= congressLimit;
}

function form4IssuerForTicker(rows, ticker) {
  const symbol = canonicalTicker(ticker);
  if (!symbol) return null;
  const issuers = new Set(rows.filter(row => row.ticker.split(",").some(part => canonicalTicker(part) === symbol))
    .map(row => row.issuerCik));
  return issuers.size === 1 ? issuers.values().next().value : null;
}

function form4Price(value, maximumFractionDigits = 10) {
  return Number.isFinite(value) ? value.toLocaleString("en-US", {
    style: "currency", currency: "USD", minimumFractionDigits: 2, maximumFractionDigits
  }) : "미기재";
}

function form4PriceWithBasis(item) {
  const basis = item.priceBasis === "weightedAverage" ? "가중평균"
    : item.priceBasis === "multipleExecutions" ? "복수 체결" : "";
  return `${form4Price(item.price)}${basis ? `<small class="form4-secondary">${basis}</small>` : ""}`;
}

function form4Dates(item) {
  return `<span>${escapeHtml(item.transDate || "미기재")}</span><small class="form4-secondary">공시 ${escapeHtml(item.filingDate)}${item.formType === "4/A" ? " · 정정 공시" : ""}</small>`;
}

function form4Security(item) {
  const title = item.securityTitle || "증권명 미기재";
  if (/^(?:common stock|common shares?|ordinary shares?)(?:,\s*(?:\$[\d.]+\s+par value|par value\s+\$[\d.]+(?:\s+per share)?))?$/i.test(title)) {
    return `<span title="${escapeHtml(title)}">보통주</span>`;
  }
  return escapeHtml(title);
}

function form4Relationship(item) {
  const ownership = item.ownership === "D" ? "직접 보유" : item.ownership === "I" ? "간접 보유" : "";
  return `${escapeHtml(item.officerTitle)}${ownership ? `<small class="form4-secondary form4-ownership">${ownership}</small>` : ""}`;
}

function validateForm4Snapshot(payload) {
  const validDate = value => typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value);
  const validNumber = value => value === null || Number.isFinite(value);
  return payload?.schemaVersion === 1 &&
    Number.isSafeInteger(payload.sourceFilings) && payload.sourceFilings > 0 &&
    Number.isSafeInteger(payload.verifiedFilings) && payload.verifiedFilings > 0 &&
    payload.verifiedFilings <= payload.sourceFilings &&
    Array.isArray(payload.transactions) && payload.transactions.every(row =>
      row && typeof row.issuerCik === "string" && /^\d{10}$/.test(row.issuerCik) &&
      typeof row.ticker === "string" && typeof row.companyName === "string" && row.companyName.trim() &&
      (row.securityTitle == null || typeof row.securityTitle === "string") &&
      typeof row.insiderName === "string" && row.insiderName.trim() &&
      typeof row.officerTitle === "string" && typeof row.isOfficer === "boolean" &&
      (row.directInsiderPurchase === undefined || typeof row.directInsiderPurchase === "boolean") &&
      validDate(row.filingDate) && (row.transDate === null || validDate(row.transDate)) &&
      /^[0-9]{10}-[0-9]{2}-[0-9]{6}$/.test(row.accessionNumber) &&
      safeSecUrl(row.secUrl) !== "#" &&
      [row.shares, row.price, row.totalValue, row.postShares].every(validNumber));
}

async function loadDashboardSnapshot(url, timeout, validate) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeout);
  try {
    const response = await fetch(url, { cache: "no-store", signal: controller.signal });
    const snapshot = response.ok ? await response.json() : null;
    return validate(snapshot) ? snapshot : null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

function loadRefreshedSnapshot(file, validate) {
  // Scheduled bot commits are available here even before the next Pages build.
  if (location.origin !== "https://xodyd1214.github.io" ||
      !location.pathname.startsWith("/stock_13f_tracker/")) return null;
  return loadDashboardSnapshot("https://raw.githubusercontent.com/xodyd1214/stock_13f_tracker/master/" + file, 5000, validate);
}

function renderDataHealth(report, now = Date.now()) {
  const summary = document.getElementById("healthSummary");
  const list = document.getElementById("healthRows");
  if (!report) {
    summary.textContent = "점검 기록을 불러오지 못했습니다.";
    summary.dataset.level = "error";
    list.replaceChildren();
    return;
  }
  const format = value => value && Number.isFinite(Date.parse(value))
    ? new Date(Date.parse(value) + 9 * 3600000).toISOString().slice(0, 16).replace("T", " ") : "확인 전";
  const stale = value => !value || now - Date.parse(value) > 40 * 3600000 || Date.parse(value) > now + 300000;
  const labels = {ok: "정상", error: "확인 필요", partial: "일부 누락", saved: "저장 일정"};
  const totals = {ok: 0, error: 0, partial: 0, saved: 0};
  list.innerHTML = Object.entries(report.datasets).map(([key, item]) => {
    const overdue = stale(item.lastSuccessAt);
    const level = overdue || !Object.hasOwn(labels, item.status) ? "error" : item.status;
    totals[level]++;
    const note = [item.detail, item.sourceVerifiedAt ? "저장 원문 확인 " + format(item.sourceVerifiedAt).slice(0, 10) : "", item.issue || (overdue ? "최근 갱신 미확인" : "")].filter(Boolean).join(" · ");
    return `<li><strong>${escapeHtml(item.name)}</strong><span class="health-level" data-level="${level}">${labels[level]}</span>
      <span class="health-verified"><span>정상 갱신 </span>${format(item.lastSuccessAt)}</span>
      <span class="health-date"><span>자료 기준 </span>${key === 'calendar' ? '다음 ' : ''}${escapeHtml(item.asOf)}</span>
      <span class="health-note">${escapeHtml(note)}</span></li>`;
  }).join("");
  summary.dataset.level = totals.error ? "error" : "ok";
  const counts = Object.entries(totals).filter(([, n]) => n).map(([key, n]) => labels[key] + " " + n);
  summary.textContent = [stale(report.checkedAt) ? "자동 점검 지연" : "", ...counts, format(report.checkedAt) + " 점검"].filter(Boolean).join(" · ");
}

async function loadDataHealth() {
  const file = "data_health.json";
  const valid = v => v?.schemaVersion === 1 && Number.isFinite(Date.parse(v.checkedAt)) &&
    v.datasets && Object.keys(v.datasets).length === 12 && Object.values(v.datasets).every(item =>
      item && typeof item.name === "string" && typeof item.detail === "string" &&
      (Number.isFinite(Date.parse(item.lastSuccessAt)) || (item.status === "error" && !item.lastSuccessAt)));
  const [local, refreshed] = await Promise.all([
    loadDashboardSnapshot(file, 6000, valid), loadRefreshedSnapshot(file, valid)
  ]);
  renderDataHealth(refreshed && (!local || refreshed.checkedAt > local.checkedAt) ? refreshed : local);
}

function hasForm4Coverage(snapshot) {
  const coverage = snapshot?.coverage;
  return coverage && typeof coverage.from === "string" && typeof coverage.through === "string" &&
    /^\d{4}-\d{2}-\d{2}$/.test(coverage.from) && /^\d{4}-\d{2}-\d{2}$/.test(coverage.through) &&
    coverage.from <= coverage.through && Number.isSafeInteger(coverage.listedIssuers) &&
    coverage.listedIssuers > 0 && snapshot.sourceFilings === snapshot.verifiedFilings &&
    snapshot.transactions.every(row => row.directInsiderPurchase === true && row.txTypeCode === "P" && row.ownership === "D");
}

async function loadVerifiedForm4() {
  if (form4Snapshot && recentForm4Snapshot) return FORM4_DATA;
  if (!form4Load) {
    form4Load = (async () => {
      const recentFile = "latest_form4_recent.json";
      const [cached, deployed, refreshed, newer] = await Promise.all([
        form4Snapshot || loadDashboardSnapshot("latest_form4_insiders.json", 10000, validateForm4Snapshot),
        loadDashboardSnapshot(recentFile, 8000, validateForm4Snapshot),
        loadRefreshedSnapshot(recentFile, validateForm4Snapshot),
        form4Snapshot ? null : loadRefreshedSnapshot("latest_form4_insiders.json", validateForm4Snapshot)
      ]);
      const archive = newer?.coverage?.trackedIssuers && newer.coverage.through >= (cached?.coverage?.through || "") ? newer : cached;
      const localRecent = hasForm4Coverage(deployed) ? deployed : null;
      const preferredRefresh = hasForm4Coverage(refreshed) && (!localRecent ||
        refreshed.coverage.through > localRecent.coverage.through ||
        (refreshed.coverage.through === localRecent.coverage.through && refreshed.coverage.from <= localRecent.coverage.from));
      recentForm4Snapshot = preferredRefresh ? refreshed : localRecent;
      if (!archive && !recentForm4Snapshot) return [];
      form4Snapshot = archive || recentForm4Snapshot;
      const archivedRows = archive?.transactions || [];
      const archivedAccessions = new Set(archivedRows.map(row => row.accessionNumber));
      FORM4_DATA = [...archivedRows, ...(recentForm4Snapshot?.transactions || [])
        .filter(row => !archivedAccessions.has(row.accessionNumber))]
        .sort((left, right) => right.filingDate.localeCompare(left.filingDate));
      state.f4FavCompanies = [...new Set(state.f4FavCompanies.map(key =>
        form4IssuerForTicker(FORM4_DATA, key) || key))];
      return FORM4_DATA;
    })();
  }
  const pending = form4Load;
  try {
    return await pending;
  } finally {
    if (form4Load === pending) form4Load = null;
  }
}

function recentDirectPurchases() {
  return recentForm4Snapshot?.transactions || FORM4_DATA.filter(row => row.directInsiderPurchase === true);
}

function form4DirectFrom() {
  const coverage = recentForm4Snapshot?.coverage;
  if (!coverage || state.f4Period !== "week") return coverage?.from;
  const weekStart = new Date(Date.parse(coverage.through) - 6 * 86400000).toISOString().slice(0, 10);
  return weekStart > coverage.from ? weekStart : coverage.from;
}

function getF4ScopeDataset() {
  if (state.f4Filter === "ALL") return FORM4_DATA;
  const rows = recentDirectPurchases();
  if (state.f4Period !== "week") return rows;
  const from = form4DirectFrom();
  return from ? rows.filter(row => row.filingDate >= from) : rows;
}

function getF4ActiveDataset() {
  const rows = getF4ScopeDataset();
  if (state.selectedF4Issuer) {
    return rows.filter(item => item.issuerCik === state.selectedF4Issuer);
  }
  if (state.isF4FavGroupActive) {
    const favorites = form4FavoriteIssuers();
    return rows.filter(item => favorites.has(item.issuerCik));
  }
  return rows;
}

const watchlist = { catalog: null, catalogLoad: null, keys: [], selected: "", ready: false, pending: null, status: "" };
const WATCH_KEY = /^\d{10}:(?:[A-Z0-9]{1,10}(?:[.-][A-Z0-9]{1,10})?)?$/;
const WATCH_LIMIT = 100;

function applyWatchPreference(keys, { issuer, key, add, etf }) {
  const isIssuer = value => etf ? value === key : typeof value === "string" && value.startsWith(`${issuer}:`);
  if (!add) return keys.filter(value => !isIssuer(value));
  return keys.some(isIssuer) ? keys : [...keys, key];
}

function effectiveWatchKeys() {
  return watchlist.pending ? applyWatchPreference(watchlist.keys, watchlist.pending) : watchlist.keys;
}

function form4FavoriteIssuers() {
  return new Set(CURRENT_USER ? effectiveWatchKeys().filter(key => !watchlist.catalog?.get(key)?.etf)
    .map(key => key.split(":", 1)[0]) : state.f4FavCompanies);
}

function renderCompanyPreferences() {
  if (state.currentFilingType === "WATCHLIST") renderWatchlist();
  if (state.currentFilingType !== "FORM4") return;
  if (state.isF4FavGroupActive) loadAndRenderForm4();
  else renderF4SidebarCompanyList();
}

function resetWatchlistAccount() {
  stopWatchFilingReads();
  Object.assign(watchlist, { keys: [], selected: "", ready: false, pending: null, status: "" });
  companyMetricsView = null;
  state.isF4FavGroupActive = false;
  document.getElementById("watchSearch").value = "";
  document.getElementById("watchCompanyList").replaceChildren();
  document.getElementById("watchCompanyTitle").textContent = "";
  for (const id of ["watchMetrics", "watch13F", "watchForm4", "watchHouse"]) document.getElementById(id).replaceChildren();
  document.getElementById("watchRecent")?.replaceChildren();
  document.getElementById("watchComparisonRows").replaceChildren();
  watchRecentFilter = "";
  watchRecentUnread = false;
  watchRecentHouseAction = watchHouseAction = "all";
  watchComparison.recent = null;
  renderWatchlist();
  if (CURRENT_USER && state.currentFilingType === "WATCHLIST") loadWatchCompanies();
  if (state.currentFilingType === "FORM4") {
    if (CURRENT_USER) loadWatchCompanies();
    loadAndRenderForm4();
  }
}

function updateWatchlist(keys) {
  const verified = Array.isArray(keys) ? [...new Set(keys.filter(key => typeof key === "string" && WATCH_KEY.test(key)))] : [];
  const changed = verified.join() !== watchlist.keys.join();
  if (changed) watchlist.keys = verified;
  const firstLoad = !watchlist.ready;
  watchlist.ready = true;
  if (firstLoad) watchlist.status = "";
  if (state.currentFilingType === "WATCHLIST" && !watchlist.selected && effectiveWatchKeys().length) {
    selectWatchCompany(effectiveWatchKeys()[0]);
  } else if (firstLoad || changed) {
    renderCompanyPreferences();
  }
}

function watchSymbol(ticker) {
  return String(ticker || "").trim().toUpperCase().replaceAll("-", ".");
}

function validateWatchCatalog(payload) {
  return payload?.fields?.join?.() === "cik,name,ticker,exchange" && Array.isArray(payload.data) &&
    payload.data.length >= 1000 && payload.data.every(row => Array.isArray(row) && row.length === 4 &&
      Number.isSafeInteger(row[0]) && row[0] > 0 && row[0] <= 9999999999 &&
      typeof row[1] === "string" && row[1].trim() && typeof row[2] === "string" && row[2] &&
      WATCH_KEY.test(`0000000000:${row[2]}`) && ["NYSE", "Nasdaq", "CBOE", "TXSE"].includes(row[3])) &&
    new Set(payload.data.map(row => watchSymbol(row[2]))).size === payload.data.length;
}

function watchCatalog(data, etfs) {
  const funds = Object.entries(etfs || {});
  const catalog = new Map(data.data.map(([cik, name, ticker, exchange]) => {
    const issuer = String(cik).padStart(10, "0");
    const key = `${issuer}:${ticker}`;
    return [key, {key, issuer, name, ticker, exchange}];
  }));
  const listed = new Set(data.data.map(row => watchSymbol(row[2])));
  for (const [ticker, {cik: issuer, name, exchange}] of funds) {
    const key = `${issuer}:${ticker}`;
    if (listed.has(ticker) && !catalog.has(key)) continue;
    catalog.set(key, {key, issuer, name, ticker, exchange, etf: true});
  }
  return catalog;
}

async function loadWatchCompanies() {
  if (watchlist.catalog) {
    const keys = effectiveWatchKeys();
    if (state.currentFilingType === "WATCHLIST" && !watchlist.selected && keys.length) selectWatchCompany(keys[0]);
    return watchlist.catalog;
  }
  if (!watchlist.catalogLoad) {
    watchlist.catalogLoad = Promise.all([
      loadDashboardSnapshot("listed_companies.json", 8000, validateWatchCatalog),
      loadDashboardSnapshot("metric_etfs.json", 5000, funds => funds && Object.entries(funds).every(([ticker, fund]) =>
        /^[A-Z]{1,5}$/.test(ticker) && /^\d{10}$/.test(fund?.cik) && typeof fund.name === 'string' &&
        typeof fund.exchange === 'string'))
    ]).then(([data, etfs]) => {
      if (data) watchlist.catalog = watchCatalog(data, etfs);
      return watchlist.catalog;
    }).finally(() => {
      watchlist.catalogLoad = null;
      if (!CURRENT_USER || state.currentFilingType !== "WATCHLIST") return;
      const keys = effectiveWatchKeys();
      if (watchlist.selected || keys.length) selectWatchCompany(watchlist.selected || keys[0]);
      else renderWatchlist();
    });
    if (state.currentFilingType === "WATCHLIST") renderWatchSearch();
  }
  return watchlist.catalogLoad;
}

function resolveForm4Favorites(favorites, companies, filings) {
  const listings = new Map();
  const byIssuer = new Map();
  for (const company of companies.values()) {
    if (company.etf) continue;
    listings.set(watchSymbol(company.ticker), company);
    if (!byIssuer.has(company.issuer)) byIssuer.set(company.issuer, []);
    byIssuer.get(company.issuer).push(company);
  }
  const filingsByIssuer = new Map();
  const filingIssuers = new Map();
  for (const row of filings) {
    if (!filingsByIssuer.has(row.issuerCik)) filingsByIssuer.set(row.issuerCik, []);
    filingsByIssuer.get(row.issuerCik).push(row);
    for (const ticker of row.ticker.split(",").map(watchSymbol).filter(Boolean)) {
      if (!filingIssuers.has(ticker)) filingIssuers.set(ticker, new Set());
      filingIssuers.get(ticker).add(row.issuerCik);
    }
  }

  const resolved = new Map();
  for (const favorite of favorites) {
    const value = favorite.trim();
    const symbol = watchSymbol(value);
    const directListing = listings.get(symbol);
    const seenIssuers = filingIssuers.get(symbol);
    if (seenIssuers?.size > 1) continue;
    const issuer = /^\d{10}$/.test(value) ? value : seenIssuers?.values().next().value || directListing?.issuer;
    if (!issuer || resolved.has(issuer)) continue;

    const issuerListings = byIssuer.get(issuer) || [];
    const issuerFilings = filingsByIssuer.get(issuer) || [];
    // A stored CIK represents the whole issuer. Prefer its filed common-stock
    // ticker when the exchange list has several classes or preferred shares.
    const commonStock = /^(?:class [\w-]+ )?(?:common (?:stock|shares?)|ordinary shares?)\b/i;
    const orderedFilings = [...issuerFilings.filter(row => row.directInsiderPurchase || commonStock.test(row.securityTitle || "")),
      ...issuerFilings];
    const reportedTickers = orderedFilings.flatMap(row => row.ticker.split(",").map(watchSymbol));
    const filedListing = reportedTickers.map(ticker => listings.get(ticker)).find(company => company?.issuer === issuer);
    const listing = directListing?.issuer === issuer ? directListing : filedListing || (issuerListings.length === 1 ? issuerListings[0] : null);
    const archivedTicker = !issuerListings.length && reportedTickers.find(ticker => ticker && WATCH_KEY.test(`${issuer}:${ticker}`));
    const key = listing?.key || (archivedTicker && `${issuer}:${archivedTicker}`);
    if (key) resolved.set(issuer, key);
  }
  return resolved;
}

function planForm4WatchImport(data, resolved) {
  const keys = Array.isArray(data?.watchCompanies) ? [...data.watchCompanies] : [];
  const imported = new Set(Array.isArray(data?.form4ImportedIssuers) ? data.form4ImportedIssuers : []);
  const previousCount = imported.size;
  const savedIssuers = new Set(keys.filter(key => typeof key === "string").map(key => key.split(":", 1)[0]));
  let added = 0;
  let remaining = 0;
  for (const [issuer, key] of resolved) {
    if (imported.has(issuer)) continue;
    if (!savedIssuers.has(issuer)) {
      if (keys.length >= WATCH_LIMIT) {
        remaining++;
        continue;
      }
      keys.push(key);
      added++;
    }
    imported.add(issuer);
  }
  return { keys, imported: [...imported], changed: imported.size !== previousCount, added, remaining };
}

async function importForm4Favorites(uid, docRef, importedIssuers) {
  const imported = new Set(Array.isArray(importedIssuers) ? importedIssuers : []);
  const favorites = state.f4FavCompanies.filter(key => !imported.has(key.trim()));
  if (!favorites.length) return;
  const ownerKey = "alpha13f_f4_watch_import_owner";
  try {
    const owner = localStorage.getItem(ownerKey);
    if (owner && owner !== uid) return;
    const [companies, filings] = await Promise.all([loadWatchCompanies(), loadVerifiedForm4()]);
    if (CURRENT_USER?.uid !== uid) return;
    if (!companies || !form4Snapshot) throw new Error("Form 4 import sources unavailable");
    const resolved = resolveForm4Favorites(favorites, companies, filings);
    if (!resolved.size) return;

    const currentOwner = localStorage.getItem(ownerKey);
    if (currentOwner && currentOwner !== uid) return;
    // The old favorites belong to the browser. Bind their import to its first
    // account so switching accounts cannot silently copy the same list again.
    if (!currentOwner) localStorage.setItem(ownerKey, uid);
    const result = await db.runTransaction(async transaction => {
      const doc = await transaction.get(docRef);
      if (CURRENT_USER?.uid !== uid) return null;
      const plan = planForm4WatchImport(doc.data(), resolved);
      if (plan.changed) transaction.set(docRef, {
        watchCompanies: plan.keys,
        form4ImportedIssuers: plan.imported,
        updatedAt: firebase.firestore.FieldValue.serverTimestamp()
      }, { merge: true });
      return plan;
    });
    if (!result || CURRENT_USER?.uid !== uid || (!result.added && !result.remaining)) return;
    const added = result.added ? `Form 4 즐겨찾기에서 ${result.added}개 기업을 가져왔습니다.` : "";
    const limit = result.remaining ? `${WATCH_LIMIT}개 저장 한도로 ${result.remaining}개는 가져오지 못했습니다.` : "";
    watchlist.status = [added, limit].filter(Boolean).join(" ");
    if (state.currentFilingType === "WATCHLIST") renderWatchlist();
  } catch (error) {
    if (CURRENT_USER?.uid === uid) {
      watchlist.status = "Form 4 즐겨찾기를 가져오지 못했습니다. 다음 로그인 때 다시 시도합니다.";
      if (state.currentFilingType === "WATCHLIST") renderWatchlist();
    }
    console.warn("Form 4 즐겨찾기 가져오기 실패:", error);
  }
}

function watchCompany(key) {
  const listed = watchlist.catalog?.get(key);
  if (listed) return listed;
  const [issuer, ticker] = key.split(":");
  const name = FORM4_DATA.find(row => row.issuerCik === issuer)?.companyName || "";
  return { key, issuer, ticker, name, exchange: "" };
}

function watchCompanyButton(company) {
  const label = company.ticker || company.name || `CIK ${company.issuer}`;
  const name = company.ticker && company.name ? `<span class="watch-company-name">${escapeHtml(company.name)}</span>` : "";
  return `<button type="button" class="btn btn-outline" data-watch-company="${escapeHtml(company.key)}" ` +
    `aria-pressed="${watchlist.selected === company.key}"><strong>${escapeHtml(label)}</strong>${name ? ` ${name}` : ""}</button>`;
}

function renderWatchSearch() {
  const status = document.getElementById("watchSearchStatus");
  const results = document.getElementById("watchSearchResults");
  const query = document.getElementById("watchSearch").value.trim().toLowerCase();
  results.replaceChildren();
  if (!watchlist.catalog) {
    status.textContent = watchlist.catalogLoad ? "SEC 상장 목록을 불러오는 중입니다." : "SEC 상장 목록을 불러오지 못했습니다.";
    return;
  }
  status.textContent = "미국 상장 기업과 지표를 제공하는 ETF를 검색합니다.";
  if (!query) return;
  const searchSymbol = watchSymbol(query);
  const matches = [...watchlist.catalog.values()].filter(company =>
    watchSymbol(company.ticker).includes(searchSymbol) || company.name.toLowerCase().includes(query));
  const exact = matches.find(company => watchSymbol(company.ticker) === searchSymbol);
  const shown = exact ? [exact, ...matches.filter(company => company !== exact).slice(0, 7)] : matches.slice(0, 8);
  status.textContent = matches.length ? `검색 결과 ${matches.length.toLocaleString()}개 · ${shown.length}개 표시` :
    "SEC 상장 목록에서 해당 기업을 찾지 못했습니다.";
  results.innerHTML = shown.map(watchCompanyButton).join("");
}

function renderWatchlist() {
  const loggedIn = !!CURRENT_USER;
  document.getElementById("watchLogin").hidden = loggedIn;
  document.getElementById("watchContent").hidden = !loggedIn;
  document.getElementById("watchDetails").hidden = !loggedIn || !watchlist.selected;
  if (!loggedIn) return;
  const keys = effectiveWatchKeys();
  const list = document.getElementById("watchCompanyList");
  list.innerHTML = keys.map(key => watchCompanyButton(watchCompany(key))).join("");
  document.getElementById("watchSyncStatus").textContent = watchlist.status || (!watchlist.ready
    ? "저장된 관심 기업을 불러오는 중입니다."
    : keys.length ? "" : "기업을 검색해 관심 목록에 추가할 수 있습니다.");
  const toggle = document.getElementById("btnWatchToggle");
  const issuer = watchlist.selected.split(":", 1)[0];
  const etf = watchlist.catalog?.get(watchlist.selected)?.etf;
  const saved = keys.filter(key => etf ? key === watchlist.selected : key.startsWith(`${issuer}:`)).length;
  toggle.textContent = watchlist.pending ? "저장 중" : saved > 1 ? `기업 관심 해제 (${saved}종목)` : saved ? "관심 해제" : "관심 기업 추가";
  toggle.disabled = !watchlist.ready || !!watchlist.pending || (!saved && !watchlist.catalog?.has(watchlist.selected));
  renderWatchSearch();
  if (keys.length) loadWatchRecentSources();
  renderWatchRecent(keys);
  renderWatchComparison();
  if (keys.length) loadWatchComparisonMetrics();
  if (watchlist.selected) refreshCompanyMetrics(watchCompany(watchlist.selected), watchlist.keys.includes(watchlist.selected));
}

function toggleWatchCompany() {
  const key = watchlist.selected;
  const issuer = key.split(":", 1)[0];
  const add = watchlist.catalog?.get(key)?.etf ? !effectiveWatchKeys().includes(key) : !form4FavoriteIssuers().has(issuer);
  if (!add || watchlist.catalog?.has(key)) changeWatchPreference(issuer, add, key);
}

async function changeWatchPreference(issuer, add, key = "") {
  const uid = CURRENT_USER?.uid;
  if (!uid || !db || !/^\d{10}$/.test(issuer) || !watchlist.ready || watchlist.pending) return;
  const limit = `관심 기업은 최대 ${WATCH_LIMIT}개까지 저장할 수 있습니다.`;
  if (add && watchlist.keys.length >= WATCH_LIMIT) {
    watchlist.status = limit;
    renderCompanyPreferences();
    return;
  }

  const operation = { issuer, add, key: key || `${issuer}:`, etf: watchlist.catalog?.get(key)?.etf };
  watchlist.pending = operation;
  watchlist.status = "";
  renderCompanyPreferences();
  const current = () => CURRENT_USER?.uid === uid && watchlist.pending === operation;
  try {
    if (add && !key) {
      const companies = await loadWatchCompanies();
      if (!current()) return;
      const filings = FORM4_DATA.filter(row => row.issuerCik === issuer);
      const listing = resolveForm4Favorites([issuer], companies || new Map(), filings).get(issuer);
      if (listing) {
        const selected = watchlist.selected === operation.key;
        operation.key = listing;
        if (selected && state.currentFilingType === "WATCHLIST") selectWatchCompany(listing);
      }
    }

    const confirmed = watchlist.keys;
    const docRef = db.collection("users").doc(uid);
    const fields = firebase.firestore.FieldValue;
    const result = await db.runTransaction(async transaction => {
      const doc = await transaction.get(docRef);
      if (!current()) return null;
      const stored = doc.data()?.watchCompanies;
      const keys = Array.isArray(stored) ? stored : [];
      const next = applyWatchPreference(keys, operation);
      if (add && next.length > WATCH_LIMIT) return null;
      const update = { watchCompanies: next, updatedAt: fields.serverTimestamp() };
      if (!add && !operation.etf) update.form4ImportedIssuers = fields.arrayUnion(issuer);
      transaction.set(docRef, update, { merge: true });
      return next;
    });
    if (!current()) return;
    if (!result) watchlist.status = limit;
    else if (watchlist.keys === confirmed) updateWatchlist(result);
  } catch (error) {
    if (current()) watchlist.status = "관심 기업을 저장하지 못했습니다. 다시 시도해 주세요.";
    console.warn("관심 기업 저장 실패:", error);
  } finally {
    if (current()) {
      watchlist.pending = null;
      if (watchlist.selected && !watchlist.catalog?.has(watchlist.selected) && !watchlist.keys.includes(watchlist.selected)) {
        watchlist.selected = "";
      }
      renderCompanyPreferences();
    }
  }
}

function watchInstitutionHoldings(holdings, ticker) {
  const symbol = watchSymbol(ticker);
  const positions = new Map();
  for (const row of holdings) {
    if (!verifiedDisplayRow(row) || row.shares <= 0 ||
        watchSymbol(getMappedTicker(row.name, row.ticker, row.cusip, row.shareType, row.putCall)) !== symbol) continue;
    const key = `${row.cik}:${row.accession}:${row.cusip}:${row.period}`;
    const position = positions.get(key);
    if (position) {
      position.shares += row.shares;
      position.value += row.value;
    } else {
      positions.set(key, { ...row });
    }
  }
  return [...positions.values()].sort((left, right) => right.period.localeCompare(left.period) || right.shares - left.shares);
}

function watchHouseDocuments(snapshot, from, through) {
  return snapshot.filings.filter(filing => filing.kind === "ptr" && filing.filed >= from && filing.filed <= through);
}

function watchHouseCoverageNote(documents) {
  const partial = documents.filter(filing => filing.partial).length;
  const unparsed = documents.filter(filing => filing.parsed === false && !filing.partial).length;
  if (partial) return `하원 원문 일부 판독 ${partial}건 · 미분석 ${unparsed}건`;
  return unparsed ? `하원 미분석 원문 ${unparsed.toLocaleString()}건 · 분석된 문서 기준` : "";
}

function watchHouseTrades(snapshot, ticker, action = "all") {
  const from = new Date(Date.parse(snapshot.asOf) - 29 * 86400000).toISOString().slice(0, 10);
  const start = from < snapshot.ptrFrom ? snapshot.ptrFrom : from;
  const symbol = watchSymbol(ticker);
  const actions = congressActionFilters[action] || [...congressActionFilters.P, ...congressActionFilters.S];
  const documents = watchHouseDocuments(snapshot, start, snapshot.asOf);
  const entries = documents.flatMap(filing => filing.rows.filter(row => actions.includes(row.action) && row.assetType === "ST" &&
      ["New", "Amended", "스캔 원문 확인", "스캔 판독"].includes(row.status) && watchSymbol(row.ticker) === symbol).map(row => ({ filing, row })));
  entries.sort((a, b) => b.filing.filed.localeCompare(a.filing.filed) || b.row.traded.localeCompare(a.row.traded));
  return {start, entries, documents};
}

function watchHouseFilingLag(traded, filed) {
  const lag = congressFilingLag(traded, filed);
  return lag === null ? "" : lag === 0 ? "당일 신고" : `신고까지 ${lag}일`;
}

function renderWatchHouseFilter(id, action, available) {
  const group = document.getElementById(id);
  group.hidden = !available;
  for (const button of group.querySelectorAll("[data-watch-house-side]")) {
    const active = button.dataset.watchHouseSide === action;
    button.classList.toggle("active", active);
    button.setAttribute("aria-pressed", String(active));
  }
}

function renderWatchHouse(company, snapshot) {
  const {start, entries, documents} = watchHouseTrades(snapshot, company.ticker, watchHouseAction);
  renderWatchHouseFilter("watchHouseTradeFilter", watchHouseAction, true);
  const rows = entries.map(({filing, row}) => [
    escapeHtml(filing.name) + `<small class="form4-secondary">${escapeHtml(filing.district)}</small>`,
    escapeHtml(congressOwners[row.owner] || "표기 없음"),
    escapeHtml(congressActions[row.action]) + (row.status === "Amended" ? '<small class="form4-secondary">정정</small>' : ''),
    escapeHtml(row.traded), escapeHtml(filing.filed), watchHouseFilingLag(row.traded, filing.filed) || "—",
    escapeHtml(row.value), watchSource(`https://disclosures-clerk.house.gov/public_disc/ptr-pdfs/${filing.year}/${filing.id}.pdf${Number.isSafeInteger(row.sourcePage) && row.sourcePage > 0 ? "#page=" + row.sourcePage : ""}`, "PDF 원문")
  ]);
  const note = [`${company.ticker} · ${start}~${snapshot.asOf} 신고분 · ${rows.length.toLocaleString()}건`,
    watchHouseCoverageNote(documents)].filter(Boolean).join(" · ");
  renderWatchTable("watchHouse", note,
    [["신고 의원", "entity"], ["소유자", "meta"], ["거래 유형", "meta"], ["거래일", "meta"], ["신고일", "meta"],
      ["신고 소요일", "meta"], ["신고 금액 구간", "amount"], ["원문", "reference"]], rows);
}

function renderWatchTable(id, note, columns, rows) {
  const heading = columns.map(([label, kind]) =>
    `<th scope="col" role="columnheader" class="watch-${kind}">${escapeHtml(label)}</th>`).join("");
  const table = entries => `<div class="table-wrapper"><table class="power-table watch-table" role="table" aria-labelledby="${id}Title">` +
    `<thead role="rowgroup"><tr role="row">${heading}</tr></thead><tbody role="rowgroup">` +
    entries.map(cells => `<tr role="row">${cells.map((cell, index) =>
      `<td role="cell" class="watch-${columns[index][1]}${index === 0 ? " form4-wide" : ""}" data-label="${escapeHtml(columns[index][0])}">${cell}</td>`).join("")}</tr>`).join("") +
    "</tbody></table></div>";
  const limit = 5;
  const remaining = rows.length - limit;
  document.getElementById(id).innerHTML = `<p class="card-sub">${escapeHtml(note)}</p>` + (rows.length
    ? table(rows.slice(0, limit)) + (remaining > 0 ? `<details><summary>나머지 ${remaining}건 보기</summary>${table(rows.slice(limit))}</details>` : "")
    : '<p class="card-sub">이 범위에서 확인된 내역이 없습니다.</p>');
}

function watchSource(url, label) {
  return `<a class="congress-link" href="${escapeHtml(url)}" target="_blank" rel="noopener noreferrer">${label}</a>`;
}

let watchRecentLoad = null;
let watchRecentFilter = "";
let watchRecentUnread = false;
let watchRecentHouseAction = "all";
let watchHouseAction = "all";
let watchFilingReads = null;
let companyMetricsLoad = null;
let companyMetricEligibilityLoad = null;
let companyMetricsView = null;
const watchComparison = {
  sort: 'ticker', direction: 1, snapshots: null, metricsLoad: null,
  requested: new Set(), queueStatus: '', recent: null
};

function validateCompanyMetrics(snapshot) {
  const isDate = value => typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value) &&
    Number.isFinite(Date.parse(value)) && new Date(value).toISOString().slice(0, 10) === value;
  if (snapshot?.schemaVersion !== 2 || !Number.isSafeInteger(snapshot.checkedAt) ||
      snapshot.checkedAt <= 0 || !snapshot.symbols || Array.isArray(snapshot.symbols)) return false;
  const entries = Object.entries(snapshot.symbols);
  return entries.length > 0 && entries.length <= 200 && entries.every(([symbol, row]) => (
    /^[A-Z0-9]+(?:\.[A-Z0-9]+)?$/.test(symbol) && (row === null || (
      /^\d{10}$/.test(row.cik) && isDate(row.closeDate) && Number.isFinite(row.close) && row.close > 0 &&
      (row.rsi14 === null || Number.isFinite(row.rsi14) && row.rsi14 >= 0 && row.rsi14 <= 100) &&
      ['success', 'preserved', 'error'].includes(row.epsStatus) &&
      (row.earnings === null || (row.earnings && row.epsStatus === 'success' &&
        row.report?.end === row.earnings.end && row.report.filed === row.earnings.filed &&
        ['10-K','10-K/A','10-Q','10-Q/A'].includes(row.report.form) &&
        /^\d{10}-\d{2}-\d{6}$/.test(row.report.accession) &&
        isDate(row.earnings.start) && isDate(row.earnings.end) && row.report.filed <= row.closeDate &&
        Date.parse(row.closeDate) - Date.parse(row.report.end) <= 155 * 86400000 &&
        isDate(row.earnings.filed) && row.earnings.start <= row.earnings.end &&
        row.earnings.end <= row.closeDate && row.earnings.end <= row.earnings.filed &&
        Number.isFinite(row.earnings.eps) && ['annual', 'quarter_sum', 'annual_ytd'].includes(row.earnings.method))) &&
      (row.perTtm === null ? (row.earnings === null ? ['eps_unavailable', 'unverified', 'etf'].includes(row.perReason) :
        row.perReason === (row.earnings.eps <= 0 ? 'non_positive_eps' : 'split')) :
        row.perReason === null && Number.isFinite(row.perTtm) && row.perTtm > 0 && row.earnings?.eps > 0)
    ))
  ));
}

async function loadCompanyMetrics() {
  if (!companyMetricsLoad) {
    const file = 'latest_company_metrics.json';
    companyMetricsLoad = Promise.all([
      loadRefreshedSnapshot(file, validateCompanyMetrics),
      loadDashboardSnapshot(file, 5000, validateCompanyMetrics)
    ]).then(snapshots => {
      const available = snapshots.filter(Boolean).sort((a, b) => b.checkedAt - a.checkedAt);
      if (!available.length) companyMetricsLoad = null;
      return available.slice(0, 1);
    });
  }
  return companyMetricsLoad;
}

function companyMetricRow(company, snapshots) {
  const symbol = watchSymbol(company.ticker);
  const rows = snapshots.map(snapshot => snapshot.symbols[symbol]).filter(row => row?.cik === company.issuer);
  rows.sort((a, b) => b.closeDate.localeCompare(a.closeDate) ||
    (b.earnings?.filed || '').localeCompare(a.earnings?.filed || ''));
  const row = rows[0];
  if (row?.earnings && snapshots[0]?.checkedAt &&
      Math.abs(Date.now() / 1000 - snapshots[0].checkedAt) > 40 * 3600) {
    return {...row, perTtm: null, earnings: null, perReason: 'unverified'};
  }
  return row;
}

function companyMetricPerLabel(row, number) {
  if (!row) return '—';
  if (row.perReason === 'etf') return '<span class="watch-per-etf">ETF</span>';
  if (row.perReason === 'non_positive_eps') return row.earnings?.eps < 0
    ? '<span class="watch-per-loss">적자</span>' : 'EPS 0';
  if (row.perTtm == null) return '<span class="watch-per-unknown">실적 미확인</span>';
  return `${row.earnings.method === 'annual_ytd' ? '약 ' : ''}${number.format(row.perTtm)}배`;
}

function renderCompanyMetrics(company, snapshots) {
  const container = document.getElementById('watchMetrics');
  const row = companyMetricRow(company, snapshots);
  if (!row) return false;
  const number = new Intl.NumberFormat('ko-KR', {maximumFractionDigits: 2});
  const { earnings, rsi14 } = row;
  const per = companyMetricPerLabel(row, number);
  const reason = {eps_unavailable: '최근 12개월 희석 EPS 자료 부족',
    non_positive_eps: '최근 12개월 희석 EPS가 0 이하', etf: 'ETF에는 개별 기업 PER을 적용하지 않습니다.',
    unverified: '최신 공시와 일치하는 실적을 확인하지 못했습니다.',
    split: '기간 중 주식분할로 EPS 기준 확인 필요'}[row.perReason];
  const method = earnings && {annual: '10-K 희석 EPS', quarter_sum: '10-K·10-Q 분기 희석 EPS 합산',
    annual_ytd: '10-K·10-Q 누적 희석 EPS로 추정'}[earnings.method];
  const period = earnings && `실적 기준 ${earnings.start} ~ ${earnings.end}`;
  const status = row.epsStatus === 'preserved' ? 'EPS 수집 실패 · 마지막 확인값 사용' :
    row.epsStatus === 'error' ? 'EPS 수집 실패' : '';
  const detail = [period, reason || method, status].filter(Boolean).join(' · ');
  container.innerHTML = `<p class="card-sub">미국장 종가 기준일
    <time datetime="${escapeHtml(row.closeDate)}">${escapeHtml(row.closeDate)}</time> · $${number.format(row.close)}</p>
    <dl class="watch-metrics-grid">
      <div><dt>PER (TTM)</dt><dd class="metric-value">${per}</dd><dd class="card-sub">${escapeHtml(detail)}</dd></div>
      <div><dt>RSI (14)</dt><dd class="metric-value">${rsi14 === null ? '산출 불가' : number.format(rsi14)}</dd>
        <dd class="card-sub">${rsi14 === null ? '수정 종가 이력 부족' : '수정 종가 기준'}</dd></div>
    </dl>`;
  return true;
}

async function loadCompanyMetricEligibility() {
  if (!companyMetricEligibilityLoad) {
    companyMetricEligibilityLoad = loadDashboardSnapshot('company_metrics_eligible.json', 5000, data => {
      if (data?.schemaVersion !== 1 || !data.companies || Array.isArray(data.companies)) return false;
      const entries = Object.entries(data.companies);
      return entries.length > 0 && entries.length <= 200 && entries.every(([key, symbol]) =>
        WATCH_KEY.test(key) && watchSymbol(key.split(':')[1]) === symbol);
    }).then(data => {
      if (!data) companyMetricEligibilityLoad = null;
      return data?.companies;
    });
  }
  return companyMetricEligibilityLoad;
}

async function refreshCompanyMetrics(company, saved) {
  const uid = CURRENT_USER?.uid;
  if (companyMetricsView?.uid === uid && companyMetricsView?.key === company.key && companyMetricsView?.saved === saved) return;
  const view = {uid, key: company.key, saved};
  companyMetricsView = view;
  const current = () => companyMetricsView === view && CURRENT_USER?.uid === uid && watchlist.selected === company.key;
  const container = document.getElementById('watchMetrics');
  container.textContent = '기업 지표를 불러오는 중입니다.';
  const snapshots = await loadCompanyMetrics();
  if (!current()) return;
  if (renderCompanyMetrics(company, snapshots)) return;
  const eligible = await loadCompanyMetricEligibility();
  if (!current()) return;
  if (!eligible) {
    container.textContent = '지표 요청 대상 목록을 불러오지 못했습니다.';
    return;
  }
  if (!Object.hasOwn(eligible, company.key)) {
    container.textContent = '현재 시세 수집 대상인 미국 주식의 지표를 요청할 수 있습니다.';
    return;
  }
  if (!saved) {
    container.textContent = '관심 기업에 저장한 뒤 지표를 요청할 수 있습니다.';
    return;
  }
  const pending = '다음 미국장 마감 후 갱신 대기';
  const symbol = eligible[company.key];
  if (snapshots.some(snapshot => Object.hasOwn(snapshot.symbols, symbol))) {
    container.textContent = pending;
    return;
  }
  try {
    if (!db) throw new Error('Firestore unavailable');
    const ref = db.collection('companyMetricRequests').doc(company.key);
    const request = await ref.get({source:'server'});
    if (request.exists) recordWatchMetricRequest(company.key);
    if (!current()) return;
    if (request.exists) {
      container.textContent = pending;
      return;
    }
    const status = document.createElement('p');
    status.className = 'card-sub';
    status.setAttribute('role', 'status');
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'btn btn-outline';
    button.textContent = '지표 추가 요청';
    button.onclick = async () => {
      if (!current() || button.disabled || !watchlist.keys.includes(company.key)) return;
      button.disabled = true;
      status.textContent = '지표 요청을 저장하고 있습니다.';
      try {
        const queued = await db.runTransaction(async transaction => {
          const existing = await transaction.get(ref);
          if (existing.exists) return true;
          if (!current()) return false;
          transaction.set(ref, {requested: true});
          return true;
        });
        if (queued) recordWatchMetricRequest(company.key);
        if (current()) container.textContent = pending;
      } catch (error) {
        if (!current()) return;
        button.disabled = false;
        status.textContent = '지표 요청을 저장하지 못했습니다. 다시 시도해 주세요.';
        console.warn('기업 지표 요청 저장 실패:', error);
      }
    };
    container.replaceChildren(button, status);
  } catch (error) {
    if (current()) container.textContent = '지표 요청 상태를 확인하지 못했습니다.';
    console.warn('기업 지표 요청 조회 실패:', error);
  }
}

function recordWatchMetricRequest(key) {
  if (watchComparison.requested.has(key)) return;
  watchComparison.requested.add(key);
  renderWatchComparison();
}

function loadWatchComparisonMetrics() {
  if (!watchComparison.snapshots?.length && !watchComparison.metricsLoad) {
    watchComparison.metricsLoad = loadCompanyMetrics().then(snapshots => {
      watchComparison.snapshots = snapshots;
      renderWatchComparison();
    }).finally(() => { watchComparison.metricsLoad = null; });
  }
  if (db && !watchComparison.queueStatus) {
    watchComparison.queueStatus = 'loading';
    db.collection('companyMetricRequests').limit(200).get({source:'server'}).then(snapshot => {
      for (const doc of snapshot.docs) {
        if (doc.data()?.requested === true) watchComparison.requested.add(doc.id);
      }
      watchComparison.queueStatus = 'ready';
    }).catch(error => {
      watchComparison.queueStatus = 'unavailable';
      console.warn('비교표 지표 요청 목록 조회 실패:', error);
    }).finally(renderWatchComparison);
  }
}

function watchComparisonRows(companies, snapshots, requests, recent, unreadCounts) {
  return companies.map(company => {
    const symbol = watchSymbol(company.ticker);
    const metric = companyMetricRow(company, snapshots);
    const pending = !metric && (requests.has(company.key) || (company.exchange &&
      snapshots.some(snapshot => snapshot.symbols[symbol] === null)));
    const filings = recent && (company.exchange || recent.hasForm4)
      ? (recent.counts.get(company.issuer) ?? 0) + (recent.counts.get(company.key) ?? 0) : null;
    const unread = filings === 0 ? 0 : filings !== null && unreadCounts
      ? (unreadCounts.get(company.issuer) ?? 0) + (unreadCounts.get(company.key) ?? 0) : null;
    return {company, metric, pending, filings, unread, ticker: company.ticker || company.name,
      close: metric?.close, closeDate: metric?.closeDate, per: metric?.perTtm, rsi: metric?.rsi14};
  });
}

function sortWatchComparison(rows, key, direction) {
  return rows.sort((a, b) => {
    const left = a[key];
    const right = b[key];
    if (left == null && right != null) return 1;
    if (right == null && left != null) return -1;
    const order = left == null ? 0 : typeof left === 'number' ? left - right : left.localeCompare(right);
    return direction * order || a.ticker.localeCompare(b.ticker) || a.company.key.localeCompare(b.company.key);
  });
}

function renderWatchComparison() {
  if (!CURRENT_USER) return;
  const keys = effectiveWatchKeys();
  const card = document.getElementById('watchComparisonCard');
  card.hidden = !keys.length;
  if (!keys.length) return;
  const {sort, direction, snapshots, requested, queueStatus, recent} = watchComparison;
  const status = [recent?.note || (watchRecentLoad ? '최근 공시 집계 중' : '최근 공시를 불러오지 못했습니다.')];
  if (!snapshots) status.push('기업 지표 확인 중');
  else if (!snapshots.length) status.push('기업 지표를 불러오지 못했습니다.');
  if (queueStatus === 'unavailable') status.push('지표 요청 상태 확인 불가');
  document.getElementById('watchComparisonStatus').textContent = status.join(' · ');

  for (const header of card.querySelectorAll('[data-watch-sort]')) {
    const active = header.dataset.watchSort === sort;
    if (active) header.setAttribute('aria-sort', direction === 1 ? 'ascending' : 'descending');
    else header.removeAttribute('aria-sort');
    header.querySelector('small').textContent = active ? (direction === 1 ? '오름차순' : '내림차순') : '';
  }

  const unreadCounts = recent && watchFilingReads?.ready ? watchRecentFilingCounts(recent.filings, watchFilingReads.ids) : null;
  const rows = sortWatchComparison(watchComparisonRows(keys.map(watchCompany), snapshots || [], requested, recent, unreadCounts), sort, direction);
  const amount = new Intl.NumberFormat('ko-KR', {minimumFractionDigits: 2, maximumFractionDigits: 2});
  const number = new Intl.NumberFormat('ko-KR', {maximumFractionDigits: 2});
  const body = document.getElementById('watchComparisonRows');
  const focused = body.contains(document.activeElement) ? document.activeElement : null;
  body.innerHTML = rows.map(({company, metric, pending, filings, unread, ticker, close, closeDate, per, rsi}) => `<tr>
    <td><button type="button" class="holdings-sort-button watch-comparison-link"
      data-watch-company="${escapeHtml(company.key)}">${escapeHtml(ticker || `CIK ${company.issuer}`)}</button>
      ${company.ticker && company.name ? `<small class="watch-comparison-company">${escapeHtml(company.name)}</small>` : ''}
      ${pending ? '<small class="watch-comparison-pending">갱신 대기</small>' : ''}</td>
    <td>${close == null ? '—' : `$${amount.format(close)}`}</td>
    <td>${closeDate ? `<time datetime="${escapeHtml(closeDate)}">${escapeHtml(closeDate)}</time>` : '—'}</td>
    <td>${companyMetricPerLabel(metric, number)}</td>
    <td>${rsi == null ? '—' : number.format(rsi)}</td>
    <td>${filings == null ? '—' : `<button type="button" class="holdings-sort-button watch-comparison-link"
      data-watch-recent-filter="${escapeHtml(company.key)}" aria-controls="watchRecent"
      aria-pressed="${watchRecentFilter === company.key}"
      aria-label="${escapeHtml(ticker || company.issuer)} 최근 7일 전체 ${number.format(filings)}건, 미확인 ${unread === null ? '집계 대기' : `${number.format(unread)}건`}">
      ${number.format(filings)}건</button><small class="watch-comparison-company">미확인 ${unread === null ? '—' : `${number.format(unread)}건`}</small>`}</td>
  </tr>`).join('');
  if (focused) {
    const attribute = focused.hasAttribute('data-watch-company') ? 'data-watch-company' : 'data-watch-recent-filter';
    body.querySelector(`[${attribute}="${CSS.escape(focused.getAttribute(attribute))}"]`)?.focus({preventScroll: true});
  }
}

function watchRecentFilings(companies, {form4, house, holdings}, from, through) {
  const filings = new Map();
  const issuers = new Map(companies.filter(company => !company.etf).map(company => [company.issuer, company]));
  const symbols = new Map(companies.filter(company => company.exchange)
    .map(company => [watchSymbol(company.ticker), company]));
  const inRange = date => date >= from && date <= through;
  const add = (company, type, id, date, reporter, detail, url, action) => {
    if (!company || !inRange(date) || url === '#') return;
    const key = `${company.key}:${type}:${id}`;
    if (!filings.has(key)) filings.set(key, {id, company, type, date, url, reporters: new Set(), details: new Map()});
    const filing = filings.get(key);
    if (reporter) filing.reporters.add(reporter);
    filing.details.set(detail, {action, count: (filing.details.get(detail)?.count ?? 0) + 1});
  };
  const quantity = shares => Number.isFinite(shares) && shares > 0 ? `${shares.toLocaleString("en-US", {maximumFractionDigits: 8})}주` : "";
  for (const row of form4?.transactions || []) {
    const company = issuers.get(row.issuerCik);
    if (!company || !inRange(row.filingDate)) continue;
    const detail = ['임원·이사 직접 매수', row.securityTitle, quantity(row.shares), row.transDate && `거래 ${row.transDate}`];
    add(company, 'Form 4', `F4_${row.accessionNumber}`, row.filingDate, row.insiderName,
      detail.filter(Boolean).join(' · '), safeSecUrl(row.secUrl));
  }
  if (house) {
    for (const company of symbols.values()) {
      for (const {filing, row} of watchHouseTrades(house, company.ticker).entries) {
        if (!inRange(filing.filed)) continue;
        const owner = Object.hasOwn(congressOwners, row.owner) ? congressOwners[row.owner] : '';
        const action = `주식 ${congressActions[row.action]}${row.status === "Amended" ? " (정정)" : ""}`;
        const detail = [action, row.asset, owner && `소유자 ${owner}`, row.shares && congressShareLabel(row.shares),
          row.value?.startsWith('$') && `신고 금액 ${row.value}`, `거래 ${row.traded}`, watchHouseFilingLag(row.traded, filing.filed)];
        add(company, '미국 하원', `HOUSE_${filing.year}_${filing.id}`, filing.filed, filing.name, detail.filter(Boolean).join(' · '),
          `https://disclosures-clerk.house.gov/public_disc/ptr-pdfs/${filing.year}/${filing.id}.pdf${Number.isSafeInteger(row.sourcePage) && row.sourcePage > 0 ? "#page=" + row.sourcePage : ""}`, row.action);
      }
    }
  }
  for (const row of holdings || []) {
    if (!inRange(row.filingDate) || row.shares <= 0 || !verifiedDisplayRow(row)) continue;
    const symbol = getMappedTicker(row.name, row.ticker, row.cusip, row.shareType, row.putCall);
    const company = symbols.get(watchSymbol(symbol));
    if (!company) continue;
    add(company, 'Form 13F', `F13_${row.accession}`, row.filingDate, row.legalName,
      `분기말 보유 · ${quantity(row.shares)} · 보유 기준일 ${row.period}`, safeSecUrl(row.sourceUrl));
  }
  return [...filings.values()].sort((a, b) => b.date.localeCompare(a.date) ||
    a.company.ticker.localeCompare(b.company.ticker) || a.type.localeCompare(b.type));
}

function watchRecentFilingDetails(filing, action) {
  const actions = congressActionFilters[action];
  return [...filing.details].filter(([, detail]) => !actions || actions.includes(detail.action));
}

function watchRecentFilingScope({company, type}) {
  return type === 'Form 4' ? company.issuer : company.key;
}

function watchRecentFilingCounts(filings, skipIds) {
  const counts = new Map();
  for (const filing of filings) {
    if (skipIds?.has(filing.id)) continue;
    const scope = watchRecentFilingScope(filing);
    counts.set(scope, (counts.get(scope) ?? 0) + 1);
  }
  return counts;
}

function stopWatchFilingReads() {
  watchFilingReads?.unsubscribe?.();
  watchFilingReads = null;
}

function loadWatchFilingReads(from, through) {
  const uid = CURRENT_USER?.uid;
  if (!uid || (watchFilingReads?.uid === uid && watchFilingReads.from === from && watchFilingReads.through === through)) return;
  stopWatchFilingReads();
  const view = {uid, from, through, ids: new Set(), pending: new Set(), ready: false, status: ''};
  watchFilingReads = view;
  if (!db) {
    view.status = '공시 확인 상태를 불러오지 못했습니다.';
    return;
  }
  view.collection = db.collection('users').doc(uid).collection('watchFilingReads');
  view.unsubscribe = view.collection.where('filingDate', '>=', from).where('filingDate', '<=', through)
    .onSnapshot({includeMetadataChanges: true}, snapshot => {
      if (watchFilingReads !== view || snapshot.metadata.fromCache) return;
      const size = view.ids.size;
      for (const doc of snapshot.docs) {
        if (!doc.metadata.hasPendingWrites) view.ids.add(doc.id);
      }
      if (view.ready && size === view.ids.size) return;
      view.ready = true;
      renderWatchRecentList();
      renderWatchComparison();
    }, error => {
      if (watchFilingReads !== view) return;
      view.ready = false;
      view.status = '공시 확인 상태를 불러오지 못했습니다.';
      renderWatchRecentList();
      renderWatchComparison();
      console.warn('공시 확인 상태 조회 실패:', error);
    });
}

async function markWatchFilingRead(id) {
  const view = watchFilingReads;
  if (!view?.ready || view.uid !== CURRENT_USER?.uid || view.pending.has(id) || view.ids.has(id)) return;
  const filing = watchComparison.recent?.filings.find(item => item.id === id);
  if (!filing) return;
  view.pending.add(id);
  view.status = '';
  renderWatchRecentList();
  try {
    await view.collection.doc(id).set({filingDate: filing.date});
    view.ids.add(id);
  } catch (error) {
    view.status = '공시 확인 상태를 저장하지 못했습니다. 다시 시도해 주세요.';
    console.warn('공시 확인 상태 저장 실패:', error);
  } finally {
    view.pending.delete(id);
    if (watchFilingReads === view) {
      renderWatchRecentList();
      renderWatchComparison();
    }
  }
}

function setWatchRecentFilter(key, unread = watchRecentUnread, houseAction = watchRecentHouseAction) {
  if (!CURRENT_USER || !watchComparison.recent || (key && !effectiveWatchKeys().includes(key))) return;
  watchRecentFilter = key;
  watchRecentUnread = unread;
  watchRecentHouseAction = houseAction;
  renderWatchRecentList(false);
  renderWatchComparison();
  const title = document.getElementById("watchRecentTitle");
  title.focus({preventScroll: true});
  title.scrollIntoView({block: "start"});
}

function renderWatchRecentList(preserveExpanded = true) {
  const selected = watchRecentFilter ? watchCompany(watchRecentFilter) : null;
  const title = document.getElementById("watchRecentTitle");
  title.textContent = selected
    ? `${selected.ticker || selected.name || selected.issuer} · 최근 7일 공시` : "최근 7일 새 공시";
  document.getElementById("btnWatchRecentAll").hidden = !selected && !watchRecentUnread && watchRecentHouseAction === "all";
  const recent = watchComparison.recent;
  renderWatchHouseFilter("watchRecentHouseFilter", watchRecentHouseAction, !!recent?.hasHouse);
  const reads = watchFilingReads;
  const unreadButton = document.getElementById("btnWatchRecentUnread");
  unreadButton.disabled = !recent || (!reads?.ready && !watchRecentUnread);
  unreadButton.setAttribute("aria-pressed", String(watchRecentUnread));
  document.getElementById("watchRecentReadStatus").textContent = recent && !reads?.ready
    ? reads?.status || "공시 확인 상태를 불러오는 중입니다." : reads?.status || "";
  const content = document.getElementById("watchRecent");
  if (!recent) {
    content.textContent = watchRecentLoad
      ? "최근 공시를 불러오는 중입니다." : "최근 공시 자료를 불러오지 못했습니다.";
    return;
  }
  if (watchRecentUnread && !reads?.ready) {
    content.replaceChildren();
    return;
  }
  const filings = recent.filings.filter(filing => {
    const scope = watchRecentFilingScope(filing);
    return (!selected || scope === selected.key || scope === selected.issuer) &&
      (!watchRecentUnread || !reads.ids.has(filing.id));
  });
  const focusedId = content.contains(document.activeElement) ? document.activeElement.dataset.watchRead : null;
  const expanded = preserveExpanded && content.querySelector("details")?.open;
  const rows = filings.flatMap(filing => {
    const details = watchRecentFilingDetails(filing, watchRecentHouseAction);
    if (!details.length) return [];
    const {id, company, type, date, reporters, url} = filing;
    const count = details.reduce((total, [, detail]) => total + detail.count, 0);
    return [[
      watchCompanyButton(selected || company), escapeHtml(type), escapeHtml(date),
      escapeHtml([...reporters].join(' · ') || '신고자 미기재'),
      details.map(([text]) => `<span class="watch-report-detail">${escapeHtml(text)}</span>`).join('') +
        (count > details.length ? `<small class="form4-secondary">공시 내 ${count.toLocaleString()}개 내역</small>` : ''),
      watchSource(url, type === '미국 하원' ? 'PDF 원문' : 'SEC 원문'),
      reads?.ids.has(id) ? '확인됨' : reads?.ready ? `<button type="button" class="btn btn-outline watch-read-button"
        data-watch-read="${escapeHtml(id)}"${reads.pending.has(id) ? ' disabled>저장 중' : '>확인 완료'}</button>` : '—'
    ]];
  });
  const houseLabel = watchRecentHouseAction === 'all' ? '' : `하원 ${congressActions[watchRecentHouseAction]} · `;
  const countLabel = `${houseLabel}${watchRecentUnread ? "미확인 " : ""}${rows.length.toLocaleString()}건`;
  renderWatchTable("watchRecent", `${recent.note} · ${countLabel}`,
    [["기업 상세", "entity"], ["공시 유형", "meta"], ["공시일", "meta"], ["신고자", "entity"], ["신고 내용", "description"],
      ["원문", "reference"], ["확인 상태", "meta"]], rows);
  if (watchRecentUnread && !rows.length) content.lastElementChild.textContent = "확인할 공시가 없습니다.";
  const more = content.querySelector("details");
  if (expanded && more) more.open = true;
  if (focusedId) {
    const button = content.querySelector(`[data-watch-read="${CSS.escape(focusedId)}"]:not(:disabled)`);
    (button || title).focus({preventScroll: true});
  }
}

function loadWatchRecentSources() {
  if (watchRecentLoad) return watchRecentLoad;
  const missing = [];
  if (!recentForm4Snapshot) missing.push(loadVerifiedForm4());
  if (!congressSnapshot) missing.push(loadCongressSnapshot());
  if (!SEC_DISPLAY || !MARKET_SYMBOLS) missing.push(loadRealSecData());
  if (!missing.length) return null;
  watchRecentLoad = Promise.allSettled(missing).then(() => {
    watchRecentLoad = null;
    if (CURRENT_USER && state.currentFilingType === "WATCHLIST") {
      renderWatchRecent(effectiveWatchKeys());
      renderWatchComparison();
    }
  });
  return watchRecentLoad;
}

function renderWatchRecent(keys) {
  watchComparison.recent = null;
  if (!keys.includes(watchRecentFilter)) watchRecentFilter = "";
  const card = document.getElementById("watchRecentCard");
  if (!card) return;
  card.hidden = !keys.length;
  if (card.hidden) {
    stopWatchFilingReads();
    watchRecentUnread = false;
    watchRecentHouseAction = "all";
    return;
  }
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit'
  }).formatToParts(new Date());
  const through = ['year', 'month', 'day'].map(part => parts.find(item => item.type === part).value).join('-');
  const from = new Date(Date.parse(through) - 6 * 86400000).toISOString().slice(0, 10);
  const form4 = recentForm4Snapshot;
  const house = congressSnapshot;
  const holdings = SEC_DISPLAY && MARKET_SYMBOLS ? RAW_HOLDINGS : null;
  const unavailable = [!form4 && 'Form 4', !house && '미국 하원', !holdings && 'Form 13F'].filter(Boolean);
  if (unavailable.length === 3) {
    renderWatchRecentList();
    return;
  }
  const filings = watchRecentFilings(keys.map(watchCompany), {form4, house, holdings}, from, through);
  const notes = [`미 동부 공시일 ${from}~${through}`];
  if (holdings) notes.push('Form 13F는 현재 확인된 기관 보유표 기준');
  if (form4) notes.push('Form 4는 발행사 기준');
  if (form4 && form4.coverage.through < through) notes.push(`Form 4 ${form4.coverage.through}까지 확인`);
  if (house) {
    if (house.asOf < through) notes.push(`하원 색인 ${house.asOf} 기준`);
    const coverage = watchHouseCoverageNote(watchHouseDocuments(house, from, through));
    if (coverage) notes.push(coverage);
  }
  if (unavailable.length) notes.push(`${unavailable.join('·')} ${watchRecentLoad ? '자료 불러오는 중' : '자료 불러오기 실패'}`);
  watchComparison.recent = {filings, counts: watchRecentFilingCounts(filings), hasForm4: !!form4, hasHouse: !!house, note: notes.join(' · ')};
  loadWatchFilingReads(from, through);
  renderWatchRecentList();
}

function selectWatchCompany(key) {
  if (!CURRENT_USER || (!watchlist.catalog?.has(key) && !effectiveWatchKeys().includes(key))) return;
  const company = watchCompany(key);
  watchlist.selected = key;
  companyMetricsView = null;
  const title = document.getElementById("watchCompanyTitle");
  title.textContent = company.name || company.ticker || `CIK ${company.issuer}`;
  if (company.exchange) {
    const meta = document.createElement("span");
    meta.className = "watch-company-meta";
    meta.textContent = ` (${company.ticker}) · ${company.exchange}`;
    title.appendChild(meta);
  }
  renderWatchlist();

  const uid = CURRENT_USER.uid;
  const current = () => CURRENT_USER?.uid === uid && watchlist.selected === key;
  const message = (id, text) => { document.getElementById(id).textContent = text; };
  for (const id of ["watch13F", "watchForm4", "watchHouse"]) message(id, "공시를 불러오는 중입니다.");
  renderWatchHouseFilter("watchHouseTradeFilter", watchHouseAction, false);

  if (company.exchange) {
    loadRealSecData().then(() => {
      if (!current()) return;
      if (!SEC_DISPLAY || !MARKET_SYMBOLS) return message("watch13F", "검증된 기관 보유 자료를 불러오지 못했습니다.");
      const rows = watchInstitutionHoldings(RAW_HOLDINGS, company.ticker).map(row => [
        escapeHtml(row.legalName), escapeHtml(row.period), row.shares.toLocaleString("en-US"),
        `$${row.value.toLocaleString("en-US")}`, watchSource(safeSecUrl(row.sourceUrl), "SEC 원문")
      ]);
      renderWatchTable("watch13F", `${company.ticker} · 확인된 운용사의 분기말 보유분 중 종목이 검증된 내역`,
        [["운용사", "entity"], ["보유 기준일", "meta"], ["보유 수량", "quantity"], ["공시 평가액", "amount"], ["원문", "reference"]], rows);
    });
    loadCongressSnapshot().then(snapshot => {
      if (!current()) return;
      if (!snapshot) return message("watchHouse", "하원 매매 공시를 불러오지 못했습니다.");
      renderWatchHouse(company, snapshot);
    });
  } else {
    for (const id of ["watch13F", "watchHouse"]) message(id, "현재 SEC 상장 목록에서 종목을 확인할 수 없습니다.");
  }

  if (company.etf) {
    message("watchForm4", "ETF는 임원·이사 직접 매수 집계 대상에서 제외됩니다.");
    return;
  }
  loadVerifiedForm4().then(() => {
    if (!current()) return;
    if (!company.exchange) title.textContent = watchCompany(key).name || title.textContent;
    if (effectiveWatchKeys().some(value => !watchlist.catalog?.has(value))) renderWatchlist();
    if (!recentForm4Snapshot) return message("watchForm4", "최근 직접 매수 공시를 불러오지 못했습니다.");
    const { from, through } = recentForm4Snapshot.coverage;
    const rows = recentForm4Snapshot.transactions.filter(row => row.issuerCik === company.issuer).map(row => [
      escapeHtml(row.insiderName) + `<small class="form4-secondary">${escapeHtml(row.officerTitle)}</small>`,
      form4Security(row), form4Dates(row), row.shares.toLocaleString("en-US"),
      form4PriceWithBasis(row), watchSource(safeSecUrl(row.secUrl), "SEC 원문")
    ]);
    renderWatchTable("watchForm4", `발행사 기준 · 공시일 ${from}~${through}`,
      [["매수자 / 직책", "entity"], ["매수한 주식", "meta"], ["거래일 / 공시일", "meta"],
        ["수량", "quantity"], ["공시 단가", "amount"], ["원문", "reference"]], rows);
  });
}

async function loadAndRenderForm4() {
  if (!form4Snapshot) {
    const body = document.getElementById("f4TableBody");
    if (body) body.innerHTML = '<tr><td colspan="9" role="status">Form 4 공시 자료를 불러오고 있습니다.</td></tr>';
  }
  await loadVerifiedForm4();
  if (state.currentFilingType !== "FORM4") return;

  const isDirect = state.f4Filter === "DIRECT";
  const scopeLabel = isDirect ? "임원·이사 직접 매수" : "전체 Form 4";
  const view = document.getElementById("viewForm4");
  if (view) view.dataset.scope = isDirect ? "direct" : "all";
  document.querySelectorAll("#f4FilterTabs [data-f4filter]").forEach(button => {
    const active = button.dataset.f4filter === state.f4Filter;
    button.classList.toggle("active", active);
    button.setAttribute("aria-pressed", String(active));
  });
  const periods = document.getElementById("f4PeriodTabs");
  if (periods) {
    periods.hidden = !isDirect || !recentForm4Snapshot;
    const coverage = recentForm4Snapshot?.coverage;
    const span = coverage ? (Date.parse(coverage.through) - Date.parse(coverage.from)) / 86400000 + 1 : 0;
    periods.querySelectorAll("[data-f4period]").forEach(button => {
      const active = button.dataset.f4period === state.f4Period;
      button.classList.toggle("active", active);
      button.setAttribute("aria-pressed", String(active));
      if (button.dataset.f4period === "all") button.textContent = span === 30 ? "최근 30일" : "확인된 전체 기간";
    });
  }
  renderF4SidebarCompanyList();

  const headerName = document.getElementById("currentGuruName");
  const headerFund = document.getElementById("currentFundName");
  const headerQuarter = document.getElementById("currentQuarter");
  const headerDesc = document.getElementById("currentGuruDesc");
  const dataset = getF4ActiveDataset();
  const issuer = FORM4_DATA.find(row => row.issuerCik === state.selectedF4Issuer);
  if (headerName) headerName.innerText = issuer?.companyName ||
    (state.isF4FavGroupActive ? "즐겨찾기 발행사" : "Form 4 내부자 거래");
  if (headerFund) headerFund.innerText = scopeLabel;
  if (headerQuarter) headerQuarter.innerText = dataset[0]
    ? `최신 공시일 ${dataset[0].filingDate}` : "표시할 공시 없음";
  if (headerDesc) {
    const counts = `발행사 ${new Set(dataset.map(row => row.issuerCik)).size.toLocaleString()}곳 · 거래 ${dataset.length.toLocaleString()}건`;
    const coverage = recentForm4Snapshot?.coverage;
    if (!form4Snapshot) headerDesc.innerText = "발행 종목이 확인된 Form 4 자료를 불러오지 못했습니다.";
    else if (isDirect && coverage) {
      const dateLabel = state.f4Period === "week" ? "공시일" : "SEC 일일 색인";
      headerDesc.innerText = `${dateLabel} ${form4DirectFrom()}~${coverage.through} · 미국 거래소 상장사 · ${counts}`;
    } else if (isDirect) {
      headerDesc.innerText = `최근 색인을 불러오지 못해 저장된 공시 표시 · ${counts}`;
    } else if (form4Snapshot.coverage?.trackedIssuers) {
      const core = form4Snapshot.coverage;
      headerDesc.innerText = `주요 ${core.trackedIssuers}개사 거래 ${core.from}~${core.through} · 이전 보관분 일부 · 미국 상장사 최근 직접 매수 포함 · ${counts}`;
    } else headerDesc.innerText = `저장된 공시 및 최근 직접 매수 · ${counts}`;
  }

  renderForm4Table();
}

function renderF4SidebarCompanyList() {
  const container = document.getElementById("f4CompanyList");
  if (!container) return;
  container.innerHTML = "";
  const favorites = form4FavoriteIssuers();
  if (!favorites.size && !watchlist.pending) state.isF4FavGroupActive = false;
  const syncStatus = document.getElementById("f4FavStatus");
  syncStatus.textContent = CURRENT_USER ? watchlist.status || (watchlist.pending ? "관심 기업 저장 중" :
    watchlist.ready ? "" : "저장된 관심 기업을 불러오는 중입니다.") : "";
  syncStatus.hidden = !syncStatus.textContent;

  const issuers = new Map();
  for (const item of getF4ScopeDataset()) {
    const key = item.issuerCik;
    const entry = issuers.get(key) || { key, symbols: new Set(), name: item.companyName, count: 0 };
    for (const symbol of item.ticker.split(",")) {
      if (symbol.trim()) entry.symbols.add(symbol.trim());
    }
    entry.count += 1;
    issuers.set(key, entry);
  }
  let comps = [...issuers.values()].map(item => ({ ...item, ticker: [...item.symbols].sort().join(", ") }));

  // 상단 레이블 카운트 동기화
  const labelEl = document.getElementById("f4CompanyListLabel");
  if (labelEl) {
    labelEl.innerText = `발행사 선택 (${comps.length}곳)`;
  }

  // 검색어 필터
  if (state.f4SidebarSearchQuery) {
    const q = state.f4SidebarSearchQuery.toLowerCase();
    comps = comps.filter(c => c.ticker.toLowerCase().includes(q) || c.name.toLowerCase().includes(q));
  }

  // 메인 상단 버튼 상태 동기화
  const btnAll = document.getElementById("btnF4AllCompanies");
  const btnFav = document.getElementById("btnF4FavCompanies");
  const subFav = document.getElementById("f4FavGroupSubtext");

  if (btnAll) {
    if (!state.selectedF4Issuer && !state.isF4FavGroupActive) {
      btnAll.classList.add("active");
    } else {
      btnAll.classList.remove("active");
    }
    btnAll.onclick = () => {
      state.selectedF4Issuer = null;
      state.isF4FavGroupActive = false;
      loadAndRenderForm4();
    };
  }

  if (btnFav) {
    if (favorites.size > 0) {
      btnFav.style.display = "block";
      if (subFav) subFav.innerText = `${favorites.size}개 기업 거래 합산`;
      if (state.isF4FavGroupActive) {
        btnFav.classList.add("active");
      } else {
        btnFav.classList.remove("active");
      }
      btnFav.onclick = () => {
        state.selectedF4Issuer = null;
        state.isF4FavGroupActive = true;
        loadAndRenderForm4();
      };
    } else {
      btnFav.style.display = "none";
    }
  }

  // 사이드바 검색 인풋 이벤트
  const sbSearch = document.getElementById("f4SidebarSearch");
  if (sbSearch) {
    sbSearch.oninput = (e) => {
      state.f4SidebarSearchQuery = e.target.value.trim();
      renderF4SidebarCompanyList();
    };
  }

  // 개별 기업 렌더링 헬퍼 함수
  const renderRow = (c) => {
    const isSelected = state.selectedF4Issuer === c.key;
    const isFav = favorites.has(c.key);

    const row = document.createElement("div");
    row.className = "guru-row-item";
    row.dataset.issuerCik = c.key;

    // 좌측 즐겨찾기 별표 버튼
    const starBtn = document.createElement("button");
    starBtn.type = "button";
    starBtn.className = `star-btn ${isFav ? 'starred' : ''}`;
    starBtn.innerHTML = isFav ? "★" : "☆";
    starBtn.title = isFav ? "즐겨찾기 해제" : "즐겨찾기 추가";
    starBtn.setAttribute("aria-label", `${c.ticker || c.name} ${starBtn.title}`);
    starBtn.setAttribute("aria-pressed", String(isFav));
    starBtn.disabled = !!CURRENT_USER && (!watchlist.ready || !!watchlist.pending);
    starBtn.onclick = (e) => {
      e.stopPropagation();
      if (CURRENT_USER) {
        changeWatchPreference(c.key, !form4FavoriteIssuers().has(c.key));
        return;
      }
      if (isFav) {
        state.f4FavCompanies = state.f4FavCompanies.filter(t => t !== c.key);
      } else {
        state.f4FavCompanies.push(c.key);
      }
      saveF4Favs();
      renderCompanyPreferences();
    };
    row.appendChild(starBtn);

    // 우측 기업 카드 버튼
    const btn = document.createElement("button");
    btn.className = `guru-card-btn ${isSelected ? 'active' : ''}`;
    btn.onclick = () => {
      state.selectedF4Issuer = c.key;
      state.isF4FavGroupActive = false;
      loadAndRenderForm4();
    };

    const initials = (c.ticker || c.name).slice(0, 2);
    btn.innerHTML = `
      <div class="guru-mini-avatar">${escapeHtml(initials)}</div>
      <div class="guru-card-info" style="flex: 1; min-width: 0;">
        <div style="display: flex; align-items: center; justify-content: space-between; gap: 4px;">
          <h4 style="margin: 0; font-size: 13px; font-weight: 700; color: var(--text-base);">${escapeHtml(c.ticker || "티커 미기재")}</h4>
          <span style="font-size: 10px; padding: 1px 5px; border-radius: 4px; background: rgba(0, 230, 118, 0.15); color: #00E676; font-weight: 700;">${c.count}건</span>
        </div>
        <p style="margin: 2px 0 0 0; font-size: 11px; color: var(--text-subdued); overflow: hidden; text-overflow: ellipsis; white-space: nowrap;">${escapeHtml(c.name)}</p>
      </div>
    `;

    row.appendChild(btn);
    container.appendChild(row);
  };

  // 즐겨찾기 목록과 일반 목록 분리
  const favList = comps.filter(c => favorites.has(c.key));
  const otherList = comps.filter(c => !favorites.has(c.key));

  favList.sort((a, b) => b.count - a.count || a.ticker.localeCompare(b.ticker));
  otherList.sort((a, b) => b.count - a.count || a.ticker.localeCompare(b.ticker));

  if (!state.f4SidebarSearchQuery && favList.length > 0) {
    // 1) 즐겨찾기 섹션 서브헤더
    const favHeader = document.createElement("div");
    favHeader.style.cssText = "font-size: 11px; font-weight: 700; color: #ffb300; padding: 6px 8px 4px; display: flex; align-items: center; gap: 5px;";
    favHeader.innerHTML = `<span>즐겨찾기 기업</span> <span style="font-size: 10px; opacity: 0.8; font-weight: 600;">(${favList.length}개)</span>`;
    container.appendChild(favHeader);

    favList.forEach(renderRow);

    // 2) 전체 상장사 섹션 서브헤더
    const otherHeader = document.createElement("div");
    otherHeader.style.cssText = "font-size: 11px; font-weight: 700; color: var(--text-subdued); padding: 12px 8px 4px; border-top: 1px dashed rgba(255,255,255,0.08); margin-top: 6px; display: flex; align-items: center; gap: 5px;";
    otherHeader.innerHTML = `<span>전체 발행사</span> <span style="font-size: 10px; opacity: 0.8; font-weight: 600;">(${otherList.length}개)</span>`;
    container.appendChild(otherHeader);

    otherList.forEach(renderRow);
  } else {
    // 검색 중이거나 즐겨찾기가 없는 경우
    const sorted = [...favList, ...otherList];
    sorted.forEach(renderRow);
  }
}

let CURRENT_F4_FILTERED_ITEMS = [];
let CURRENT_F4_PAGE_INDEX = 1;
const F4_PAGE_SIZE = 80;

function renderForm4Table() {
  const tbody = document.getElementById("f4TableBody");
  if (!tbody) return;
  tbody.innerHTML = "";
  CURRENT_F4_PAGE_INDEX = 1;
  CURRENT_F4_FILTERED_ITEMS = [];
  const more = document.getElementById("btnF4More");
  if (more) more.hidden = true;

  let list = getF4ActiveDataset();

  if (state.f4Query) {
    list = list.filter(item => [item.ticker, item.companyName, item.securityTitle, item.insiderName]
      .some(value => value?.toLowerCase().includes(state.f4Query)));
  }

  if (list.length === 0) {
    tbody.innerHTML = `<tr><td class="form4-wide text-center" colspan="${state.f4Filter === "DIRECT" ? 7 : 9}" style="padding: 40px; color: var(--text-muted);">${form4Snapshot ? "선택한 범위와 검색 조건에 맞는 거래가 없습니다." : "발행 종목을 확인한 Form 4 자료를 불러오지 못했습니다."}</td></tr>`;
    return;
  }

  CURRENT_F4_FILTERED_ITEMS = list;
  appendNextF4PageRows();
}

function appendNextF4PageRows() {
  const tbody = document.getElementById("f4TableBody");
  if (!tbody || !CURRENT_F4_FILTERED_ITEMS || CURRENT_F4_FILTERED_ITEMS.length === 0) return;

  const start = (CURRENT_F4_PAGE_INDEX - 1) * F4_PAGE_SIZE;
  const end = Math.min(start + F4_PAGE_SIZE, CURRENT_F4_FILTERED_ITEMS.length);
  if (start >= CURRENT_F4_FILTERED_ITEMS.length) return;

  const chunk = CURRENT_F4_FILTERED_ITEMS.slice(start, end);
  const fragment = document.createDocumentFragment();
  const direct = state.f4Filter === "DIRECT";

  chunk.forEach(item => {
    const tr = document.createElement("tr");
    tr.setAttribute("role", "row");
    tr.style.cursor = "pointer";
    tr.onclick = (e) => {
      if (e.target.closest("a")) return;
      openInsiderModal(item.issuerCik);
    };

    let txBadgeClass = "action-badge badge-f4-etc";
    if (item.txTypeCode === "P") txBadgeClass = "action-badge badge-f4-buy";
    else if (item.txTypeCode === "S") txBadgeClass = "action-badge badge-f4-sale";
    else if (item.txTypeCode === "M" || item.txTypeCode === "C") txBadgeClass = "action-badge badge-f4-option";
    else if (item.txTypeCode === "A") txBadgeClass = "action-badge badge-f4-award";
    else if (item.txTypeCode === "G") txBadgeClass = "action-badge badge-f4-gift";
    else if (item.txTypeCode === "F") txBadgeClass = "action-badge badge-f4-tax";

    const formattedShares = item.shares?.toLocaleString(undefined, { maximumFractionDigits: 8 }) ?? "—";
    const formattedVal = form4Price(item.totalValue, 2);
    const formattedPost = item.postShares?.toLocaleString(undefined, { maximumFractionDigits: 8 }) ?? "—";

    tr.innerHTML = `
      <td class="text-left form4-wrap form4-wide" role="cell" data-label="${direct ? "매수한 주식" : "거래한 증권"}">
        <strong>${escapeHtml(item.companyName)}</strong>${item.ticker ? ` (${escapeHtml(item.ticker)})` : ""}
        <small class="form4-secondary">${form4Security(item)}</small>
      </td>
      <td class="text-left form4-wrap form4-wide" role="cell" data-label="${direct ? "매수자 / 직책" : "신고자 / 직책"}">
        <strong>${escapeHtml(item.insiderName)}</strong>
        <span class="form4-secondary">${form4Relationship(item)}</span>
      </td>
      <td class="text-left font-mono form4-date form4-wide" role="cell" data-label="거래일">${form4Dates(item)}</td>
      <td class="text-center form4-all-only" role="cell" data-label="거래 유형"><span class="action-badge ${txBadgeClass}">${escapeHtml(insiderLabel(item))}</span></td>
      <td class="text-right font-mono font-medium" role="cell" data-label="수량">${formattedShares}</td>
      <td class="text-right font-mono" role="cell" data-label="공시 단가">${form4PriceWithBasis(item)}</td>
      <td class="text-right font-mono font-bold" role="cell" data-label="거래 금액" style="color: ${item.txTypeCode === 'P' ? '#00E676' : (item.txTypeCode === 'S' ? '#FF5252' : '#fff')};">${formattedVal}</td>
      <td class="text-right font-mono form4-all-only" role="cell" data-label="거래 후 보유수량" style="color: var(--text-muted);">${formattedPost}</td>
      <td class="text-center" role="cell" data-label="출처">
        <a href="${escapeHtml(safeSecUrl(item.secUrl))}" target="_blank" rel="noopener noreferrer" class="sec-link-btn" title="SEC 공식 원문 공시 보기" onclick="event.stopPropagation();" style="display: inline-flex; align-items: center; padding: 2px 6px; border-radius: 4px; background: rgba(255,255,255,0.06); color: #00E676; font-size: 11px; text-decoration: none; border: 1px solid rgba(0,230,118,0.2);">
          SEC 원문
        </a>
      </td>
    `;
    fragment.appendChild(tr);
  });

  tbody.appendChild(fragment);
  CURRENT_F4_PAGE_INDEX++;
  const more = document.getElementById("btnF4More");
  if (more) more.hidden = end >= CURRENT_F4_FILTERED_ITEMS.length;
}

function openInsiderModal(issuerKey) {
  const modal = document.getElementById("insiderModal");
  if (!modal) return;

  const tickerItems = getF4ScopeDataset().filter(item => item.issuerCik === issuerKey);
  if (tickerItems.length === 0) return;

  const first = tickerItems[0];
  modal.dataset.scope = state.f4Filter === "DIRECT" ? "direct" : "all";
  const elTicker = document.getElementById("insiderModalTicker");
  const elName = document.getElementById("insiderModalName");
  const elSector = document.getElementById("insiderModalSector");

  if (elTicker) elTicker.innerText = first.ticker || "Form 4";
  if (elName) elName.innerText = first.companyName;
  if (elSector) elSector.innerText = state.f4Filter === "DIRECT" ? "임원·이사 직접 매수" : "저장된 SEC Form 4 공시의 거래 내역";

  // 통계 계산
  const buyItems = tickerItems.filter(item => item.txTypeCode === "P");
  const saleItems = tickerItems.filter(item => item.txTypeCode === "S");
  const totalVal = [...buyItems, ...saleItems].reduce((sum, item) => sum + (item.totalValue || 0), 0);

  const elCount = document.getElementById("insiderModalCount");
  if (elCount) elCount.innerText = `${tickerItems.length}건`;

  const elBuyCount = document.getElementById("insiderModalBuyCount");
  if (elBuyCount) elBuyCount.innerText = `${buyItems.length}건 (${formatMoney(buyItems.reduce((s, i) => s + i.totalValue, 0))})`;

  const elSaleCount = document.getElementById("insiderModalSaleCount");
  if (elSaleCount) elSaleCount.innerText = `${saleItems.length}건 (${formatMoney(saleItems.reduce((s, i) => s + i.totalValue, 0))})`;

  const elTotalVal = document.getElementById("insiderModalTotalVal");
  if (elTotalVal) elTotalVal.innerText = [...buyItems, ...saleItems].some(item => item.totalValue !== null)
    ? formatMoney(totalVal) : "—";

  // 테이블 렌더링
  const tbody = document.getElementById("insiderModalTableBody");
  if (tbody) {
    tbody.innerHTML = "";
    // 공시일 최신순
    const sorted = [...tickerItems].sort((a, b) => new Date(b.filingDate) - new Date(a.filingDate));
    
    sorted.forEach(item => {
      const isBuy = item.txTypeCode === "P";
      const tr = document.createElement("tr");
      tr.innerHTML = `
        <td>${form4Dates(item)}</td>
        <td class="form4-wrap">${form4Security(item)}</td>
        <td class="form4-wrap"><strong>${escapeHtml(item.insiderName)}</strong></td>
        <td class="form4-wrap">${form4Relationship(item)}</td>
        <td class="text-center">
          <span class="badge-tx ${isBuy ? 'badge-tx-buy' : (insiderCode(item) === 'S' ? 'badge-tx-sale' : '')}">
            ${escapeHtml(insiderLabel(item))}
          </span>
        </td>
        <td class="text-right">${item.shares?.toLocaleString() ?? "—"}</td>
        <td class="text-right">${form4PriceWithBasis(item)}</td>
        <td class="text-right text-green"><strong>${form4Price(item.totalValue, 2)}</strong></td>
        <td class="text-right">${item.postShares?.toLocaleString() ?? "—"}</td>
        <td class="text-center">
          <a href="${escapeHtml(safeSecUrl(item.secUrl))}" target="_blank" class="sec-doc-link">SEC 공시 ↗</a>
        </td>
      `;
      tbody.appendChild(tr);
    });
  }

  // 외부 링크
  const secLink = document.getElementById("insiderModalSecLink");
  if (secLink) secLink.href = safeSecUrl(first.secUrl || 'https://www.sec.gov/edgar/searchedgar/companysearch');

  const yahooLink = document.getElementById("insiderModalYahooLink");
  if (yahooLink) {
    yahooLink.hidden = !first.ticker;
    if (first.ticker) yahooLink.href = `https://finance.yahoo.com/quote/${encodeURIComponent(first.ticker.split(",")[0].trim().replace(".", "-"))}/insider-roster`;
  }

  modal.classList.add("active");
  document.body.style.overflow = "hidden";
}

function closeInsiderModal() {
  const modal = document.getElementById("insiderModal");
  if (modal) {
    modal.classList.remove("active");
    document.body.style.overflow = "";
  }
}

async function loadAndRender13D() {
  if (!FILING_13D_DATA) {
    const file = "latest_13d_filings.json";
    const valid = rows => Array.isArray(rows) && rows.length && rows.every(r => r?.filingDate && r.investorName && r.targetCompany && safeSecUrl(r.docUrl) !== "#");
    schedule13DLoad ??= Promise.all([loadDashboardSnapshot(file, 8000, valid), loadRefreshedSnapshot(file, valid)])
      .then(([saved, fresh]) => {
        FILING_13D_DATA = fresh && (!saved || fresh[0].filingDate >= saved[0].filingDate) ? fresh : saved;
      })
      .finally(() => { schedule13DLoad = null; });
    render13DTable();
    await schedule13DLoad;
  }
  if (!["13D", "13G"].includes(state.currentFilingType)) return;
  if (!FILING_13D_DATA) {
    render13DTable();
    return;
  }

  const activistItems = FILING_13D_DATA.filter(item => item.isActivist);
  const passiveItems = FILING_13D_DATA.filter(item => !item.isActivist);

  const elCnt = document.getElementById("d13MetricCount");
  if (elCnt) elCnt.innerText = `${FILING_13D_DATA.length}건`;

  const elActCnt = document.getElementById("d13MetricActivistCount");
  if (elActCnt) elActCnt.innerText = `${activistItems.length}건`;

  const elPassCnt = document.getElementById("d13MetricPassiveCount");
  if (elPassCnt) elPassCnt.innerText = `${passiveItems.length}건`;

  // 최다 공시 투자자
  const invMap = Object.create(null);
  FILING_13D_DATA.forEach(item => {
    invMap[item.investorName] = (invMap[item.investorName] || 0) + 1;
  });
  let topInv = "-";
  let maxInvCnt = 0;
  for (const [k, v] of Object.entries(invMap)) {
    if (v > maxInvCnt) {
      maxInvCnt = v;
      topInv = k;
    }
  }
  const elTopInv = document.getElementById("d13MetricTopInvestor");
  if (elTopInv) elTopInv.innerText = topInv;

  const elTopInvSub = document.getElementById("d13MetricTopInvestorSub");
  if (elTopInvSub) elTopInvSub.innerText = `총 ${maxInvCnt}건 지분 공시 제출`;

  // 필터 카운트
  const elCntAll = document.getElementById("d13CountAll");
  if (elCntAll) elCntAll.innerText = FILING_13D_DATA.length;
  const elCnt13D = document.getElementById("d13Count13D");
  if (elCnt13D) elCnt13D.innerText = activistItems.length;
  const elCnt13G = document.getElementById("d13Count13G");
  if (elCnt13G) elCnt13G.innerText = passiveItems.length;

  render13DTable();
}

function render13DTable() {
  const tbody = document.getElementById("d13TableBody");
  if (!tbody) return;
  if (!FILING_13D_DATA) {
    const status = schedule13DLoad ? "지분 공시 자료를 불러오고 있습니다." : "지분 공시 자료를 불러오지 못했습니다.";
    tbody.innerHTML = `<tr><td colspan="7" role="status">${status}</td></tr>`;
    return;
  }
  tbody.innerHTML = "";

  let list = [...FILING_13D_DATA];

  if (state.d13Filter === "13D") {
    list = list.filter(item => item.isActivist);
  } else if (state.d13Filter === "13G") {
    list = list.filter(item => !item.isActivist);
  }

  if (state.d13Query) {
    const q = state.d13Query.toLowerCase().trim();
    list = list.filter(item =>
      (item.investorName && item.investorName.toLowerCase().includes(q)) ||
      (item.fundName && item.fundName.toLowerCase().includes(q)) ||
      (item.targetCompany && item.targetCompany.toLowerCase().includes(q)) ||
      (item.targetTicker && item.targetTicker.toLowerCase().includes(q))
    );
  }

  if (list.length === 0) {
    tbody.innerHTML = `<tr><td colspan="7" class="text-center" style="padding: 40px; color: var(--text-muted);">조건에 일치하는 13D/13G 공시가 없습니다.</td></tr>`;
    return;
  }

  list.forEach(item => {
    const tr = document.createElement("tr");
    
    // 지분율 포맷팅
    let pctDisplay = `<span style="color: var(--text-muted); font-size: 12px;">미확인</span>`;
    if (item.percentOwned !== null && item.percentOwned !== undefined) {
      const pctVal = typeof item.percentOwned === "number" ? item.percentOwned.toFixed(1) : item.percentOwned;
      const pctColor = item.isActivist ? '#c084fc' : '#60a5fa';
      pctDisplay = `<span style="font-size: 13px; font-weight: 700; color: ${pctColor};">${escapeHtml(pctVal)}%</span>`;
    }

    tr.innerHTML = `
      <td>${escapeHtml(item.filingDate)}</td>
      <td><strong style="color: var(--text-base);">${escapeHtml(item.formType)}</strong></td>
      <td>
        <div class="stock-name-cell">
          <span class="stock-ticker" style="font-size: 13px;">${escapeHtml(item.investorName)}</span>
          <span class="stock-company">${escapeHtml(item.fundName)}</span>
        </div>
      </td>
      <td>
        <div class="stock-name-cell">
          ${item.targetTicker ? `<span class="stock-ticker" style="font-size: 13px; color: var(--spotify-green);">${escapeHtml(item.targetTicker)}</span>` : ''}
          <span class="stock-company" style="font-weight: 600; color: var(--text-base);">${escapeHtml(item.targetCompany)}</span>
        </div>
      </td>
      <td class="text-center">
        ${pctDisplay}
      </td>
      <td class="text-center">
        <span class="badge-tx ${item.isActivist ? 'badge-activist' : 'badge-passive'}">
          ${item.isActivist ? '상세 신고' : '간소화 신고'}
        </span>
      </td>
      <td class="text-center">
        <a href="${escapeHtml(safeSecUrl(item.docUrl))}" target="_blank" class="sec-doc-link">SEC 원문 ↗</a>
      </td>
    `;
    tbody.appendChild(tr);
  });
}

// ==============================================================================
// Macro Compass & Economic Pulse Engine (Fed Rates, BLS CPI/Labor, Calendar)
// ==============================================================================

const HELP_TOPICS = {
  "13F": [
    "Form 13F 기관 보유 공시",
    "일정 규모 이상 기관 운용사가 분기 말에 보유한 신고 대상 증권을 미국 SEC에 제출하는 공시예요.",
    "운용사와 보유 기준일을 먼저 보고, 종목별 수량과 평가액을 확인해요. 분기말 평가단가는 같은 기준일의 평가액을 수량으로 나눈 값이에요.",
    "통상 분기 말부터 45일 안에 제출해요. 매매 시점과 실제 매입가는 별도 자료가 필요해요. 사이트의 종합 화면은 기준일이 다른 검증된 일부 공시를 합산해요."
  ],
  holdingTicker: [
    "종목 / 티커",
    "기관이 공시한 증권의 이름과 확인된 거래소 종목 코드예요.",
    "AAPL은 애플의 티커예요. 티커가 확인되지 않은 증권은 공시의 증권 식별번호인 CUSIP으로 표시해요."
  ],
  holdingSector: [
    "섹터",
    "종목을 기술, 금융처럼 산업별로 분류한 값이에요.",
    "Other는 기타 분류예요. 산업을 확인하지 못한 종목도 여기에 들어갈 수 있어요."
  ],
  holdingManagers: [
    "보유 운용사",
    "선택한 범위에서 이 종목의 보유를 신고한 SEC 법인 수예요.",
    "14개사 보유는 이 사이트에서 확인한 공시 중 14개 법인이 이 종목을 보고했다는 뜻이에요. 기관별 보유 기준일은 종목 상세에서 볼 수 있어요."
  ],
  holdingChange: [
    "공시 보유 변화",
    "같은 기관의 같은 증권을 직전 분기와 이번 분기 공시에서 비교한 결과예요.",
    "20/23곳 비교 가능은 보유를 보고한 23곳 중 20곳에서 직전 분기 비교가 가능하다는 뜻이에요. 증가·감소 건수는 비교 가능한 기관에서 집계해요.",
    "신규는 직전 공시에서 해당 종목이 보고되지 않았다는 뜻이에요. 비교 자료 없음은 직전 수량을 확인할 수 없는 경우예요. 수량에는 주식분할도 반영될 수 있어요."
  ],
  holdingShares: [
    "주식 수",
    "기관이 보유 기준일에 보유했다고 공시한 주식 수예요. 여러 기관을 보는 화면에서는 각 공시 수량을 합산해요.",
    "K는 천 주, M은 백만 주예요. 기관별 정확한 수량과 기준일은 종목 상세에서 볼 수 있어요."
  ],
  holdingValue: [
    "총 평가 금액 ($)",
    "기관이 분기 말에 보유한 이 종목의 공시 평가액이에요. 여러 기관을 보는 화면에서는 각 공시 평가액을 달러로 합산해요.",
    "B는 10억 달러, M은 100만 달러예요. 기관마다 보유 기준일이 다를 수 있어요."
  ],
  holdingWeight: [
    "통합 비중 (%)",
    "선택한 기관 또는 기관 묶음의 공시 주식 평가액 합계에서 이 종목이 차지하는 비율이에요.",
    "4%는 화면이 집계하는 전체 공시 주식 평가액의 4%가 이 종목이라는 뜻이에요."
  ],
  holdingUnitValue: [
    "분기말 평가단가",
    "같은 기준일의 공시 평가액을 보유 주식 수로 나눈 주당 금액이에요.",
    "분기 말에 주당 얼마로 평가됐는지 보여줘요. 기관이 실제로 지불한 매입 단가는 Form 13F에 공개되지 않아요.",
    "여러 기관의 보유 기준일이 서로 다른 행은 ‘—’로 표시해요."
  ],
  holdingQuote: [
    "최근 조회 시세",
    "달러 기준 시세입니다. 최근 종가는 주말과 휴장일을 지나 다음 거래일 마감까지 표시합니다.",
    "분기말 평가단가는 공시 기준일의 값이고, 이 열은 최근 조회한 시세예요. 유효한 시세가 있는 종목에만 값을 표시해요."
  ],
  FORM4: [
    "Form 4 내부자 거래 공시",
    "상장사 임원·이사나 해당 주식 종류의 10%를 초과해 보유한 주요 주주 등이 증권 보유 변동을 SEC에 신고하는 공시예요.",
    "거래일과 공시일을 구분하고 거래 코드를 먼저 봐요. P는 매수, S는 매도, A는 보상 취득, M은 옵션 등 파생증권의 행사·전환에 쓰여요.",
    "보상 지급이나 세금 처리에 따른 보유 변동도 포함돼요. 거래의 성격과 배경은 SEC 원문 주석에서 확인해요."
  ],
  directPurchase: [
    "임원·이사 직접 매수",
    "이 화면은 미국 거래소 상장사의 임원·이사가 자기 회사 보통주를 직접 보유로 신고한 매수 중 단가가 확인된 건을 보여줘요.",
    "거래일과 공시 단가, 수량을 함께 봐요. 표시 금액은 공시 단가에 수량을 곱한 값이에요.",
    "매수 코드 P에는 장내 매수와 사적 매수가 모두 포함될 수 있어요. 거래 장소와 조건은 SEC 원문 주석에 기재된 범위에서 확인해요."
  ],
  "13D": [
    "Schedule 13D 대량 보유 공시",
    "해당 증권 종류의 5%를 초과해 실질 보유한 투자자가 지분과 취득 목적 등을 밝히는 상세 공시예요.",
    "신고자와 지분율을 확인한 뒤, SEC 원문 4번 항목에서 취득 목적과 이사회 변경 같은 계획이 적혀 있는지 살펴봐요.",
    "정정 공시는 기존 보유분의 변동이나 계획 변경을 담을 수 있어요. 공시일과 실제 취득일, 최초 신고인지 정정인지 함께 확인해요."
  ],
  "13G": [
    "Schedule 13G 대량 보유 공시",
    "해당 증권 종류의 5%를 초과해 실질 보유한 투자자 중 요건을 충족하는 기관, 수동적 투자자 등이 사용하는 간소화 공시예요.",
    "신고자 유형, 신고 기준일, 지분율을 함께 보고 이전 공시와 비교해요.",
    "신고 주기는 투자자 유형과 보유 상황에 따라 달라요. 실제 보유 시점을 파악하려면 공시일과 원문의 기준일을 각각 확인해요."
  ],
  CONGRESS: [
    "미국 하원 금융 공시",
    "하원의원 등이 제출한 거래 보고서와 연례 보유 내역이에요. 거래 보고서에는 일정 기준을 넘는 증권 거래가 담겨요.",
    "신고 의원, 자산 소유자, 거래일과 공시일을 각각 봐요. 금액은 공시에서 제시한 구간으로 표시돼요.",
    "배우자나 부양 자녀의 거래도 포함될 수 있어요. 주식 수량과 체결 단가는 원문에 공개된 범위에서 확인해요."
  ],
  fed: [
    "연준 기준금리",
    "미국 중앙은행인 연준이 은행끼리 하룻밤 돈을 빌릴 때 적용되는 금리에 대해 정하는 목표 범위예요.",
    "범위는 연준의 목표이고, 실효금리(EFFR)는 실제 거래에서 관측된 금리예요."
  ],
  cpi: [
    "소비자물가지수 (CPI)",
    "식료품, 집세, 교통비처럼 가계가 자주 쓰는 상품과 서비스의 가격이 얼마나 달라졌는지 보여줘요.",
    "전년 대비(YoY) +3%는 같은 소비 장바구니가 작년 같은 달보다 평균 3% 비싸졌다는 뜻이에요."
  ],
  unemployment: [
    "실업률",
    "일하는 사람과 구직자 등을 합친 경제활동인구 중 실업 상태인 사람의 비율이에요.",
    "실업률 4%는 경제활동인구 100명 중 약 4명이 실업 상태라는 뜻이에요."
  ],
  spread: [
    "장단기 금리차 (10년물 − 3개월물)",
    "미국 10년물 국채 수익률에서 3개월물 국채 수익률을 뺀 값이에요.",
    "4.8%에서 4.0%를 빼면 +0.8%p예요. 0 아래는 단기 금리가 더 높은 ‘역전’ 구간으로, 경기 둔화 가능성을 살필 때 참고해요."
  ],
  benchmark: [
    "지표와 비교 기준선",
    "기준선은 관측값을 읽는 눈금이에요. 비교하기 전에 같은 지표와 단위인지 살펴봐요.",
    "장단기 금리차의 0%p는 두 금리가 같은 지점이에요. 연준의 장기 물가 목표 2%는 개인소비지출 물가지수(PCE)를 기준으로 해요."
  ],
  yieldChart: [
    "만기별 미국 국채 수익률 차트",
    "미국 정부가 돈을 빌리는 기간에 따라 시장 수익률이 어떻게 움직였는지 보여줘요. 3M은 3개월, 5Y와 10Y는 5년과 10년이에요.",
    "같은 날짜에서 세 선의 높이를 비교해 보세요. 10년물 선이 3개월물 선보다 아래면 그날은 단기 수익률이 더 높았어요."
  ],
  yield10Y: [
    "미국 10년물 국채 수익률",
    "만기가 10년인 미국 국채의 연간 시장 수익률을 보여줘요.",
    "장기 금리의 대표적인 눈금이에요. 주택담보대출처럼 돈을 오래 빌리는 시장의 금리와 함께 보면 좋아요."
  ],
  yield3M: [
    "미국 3개월물 국채 수익률",
    "미국 정부가 약 3개월 동안 돈을 빌릴 때의 수익률을 연간 기준으로 표시한 값이에요.",
    "화면의 4%는 1년 기준으로 환산한 값이에요. 만기가 다른 채권도 같은 단위로 비교할 수 있어요."
  ],
  yield5Y: [
    "미국 5년물 국채 수익률",
    "만기가 5년인 미국 국채의 연간 시장 수익률을 보여줘요.",
    "3개월물과 10년물 사이에 놓고 보면 단기·중기·장기 수익률이 어떻게 다른지 한눈에 볼 수 있어요."
  ],
  dxy: [
    "달러 인덱스 (DXY)",
    "유로와 엔화 등 주요 6개 통화에 견줘 미국 달러가 얼마나 강한지 보여주는 지수예요.",
    "DXY가 100에서 102로 오르면 이 통화 묶음에 대한 달러 가치가 오른 거예요."
  ],
  wti: [
    "WTI 국제유가",
    "WTI는 미국의 대표 원유 가격 기준이에요. 이 화면은 WTI 원유 선물의 배럴당 달러 가격을 보여줘요.",
    "유가가 오르면 휘발유와 운송 비용에도 영향을 줄 수 있어 물가 지표와 함께 살펴봐요."
  ],
  gold: [
    "국제 금 시세",
    "이 화면은 국제 금 선물 가격을 트로이온스당 달러로 보여줘요.",
    "금값은 달러, 금리, 금을 찾는 수요의 영향을 함께 받아요. 금 시세와 달러 지수를 나란히 비교해 볼 수 있어요."
  ],
  FED: [
    "FOMC 금리 결정",
    "연준에서 통화정책을 결정하는 위원회(FOMC)가 기준금리 목표 범위와 결정 이유를 발표하는 일정이에요.",
    "이번 금리를 올렸는지, 내렸는지, 유지했는지부터 보세요. 결정문에는 그 판단에 영향을 준 물가와 고용 상황도 나와요."
  ],
  LABOR: [
    "미국 고용보고서 (NFP)",
    "미국의 월간 고용보고서예요. 비농업 고용(NFP)은 농업을 제외한 사업체의 급여 일자리가 얼마나 늘거나 줄었는지 보여주는 대표 숫자예요.",
    "‘+15만’은 전달보다 일자리가 약 15만 개 늘었다는 뜻이에요. 같은 보고서에 나오는 실업률과 함께 읽어 보세요."
  ]
};

function macroHelpButton(key, label) {
  return `<button type="button" class="macro-help-button" data-macro-help="${key}" aria-label="${escapeHtml(label)} 설명" aria-controls="macroHelp" aria-expanded="false" title="">?</button>`;
}

function setupMacroHelp() {
  const panel = document.getElementById("macroHelp");
  if (!panel) return;
  const title = document.getElementById("macroHelpTitle");
  const meaning = document.getElementById("macroHelpMeaning");
  const reading = document.querySelector("#macroHelpReading span");
  const caution = document.getElementById("macroHelpCaution");
  const cautionText = caution.querySelector("span");
  const buttonSelector = ".macro-help-button";
  let trigger = null;
  let pinned = false;
  let hideTimer;

  function close() {
    clearTimeout(hideTimer);
    trigger?.setAttribute("aria-expanded", "false");
    trigger = null;
    pinned = false;
    panel.hidden = true;
  }

  function position() {
    if (!trigger) return;
    const rect = trigger.getBoundingClientRect();
    const { clientWidth: width, clientHeight: height } = document.documentElement;
    if (!rect.width || rect.bottom <= 0 || rect.top >= height || rect.right <= 0 || rect.left >= width) {
      close();
      return;
    }
    const margin = 12;
    const gap = 5;
    const below = height - rect.bottom;
    const above = rect.top;
    const panelHeight = panel.offsetHeight;
    const top = below >= panelHeight + gap + margin || below >= above
      ? rect.bottom + gap : rect.top - panelHeight - gap;
    panel.style.left = `${Math.max(margin, Math.min(rect.left, width - panel.offsetWidth - margin))}px`;
    panel.style.top = `${Math.max(margin, Math.min(top, height - panelHeight - margin))}px`;
  }

  function open(button, keepOpen) {
    const help = HELP_TOPICS[button.dataset.macroHelp];
    if (!help) return;
    close();
    trigger = button;
    pinned = keepOpen;
    [title.textContent, meaning.textContent, reading.textContent] = help;
    cautionText.textContent = help[3] || "";
    caution.hidden = !help[3];
    panel.setAttribute("aria-describedby", caution.hidden
      ? "macroHelpMeaning macroHelpReading" : "macroHelpMeaning macroHelpReading macroHelpCaution");
    panel.classList.toggle("above-modal", !!button.closest(".modal-backdrop"));
    trigger.setAttribute("aria-expanded", "true");
    panel.hidden = false;
    position();
  }

  document.addEventListener("pointerover", (event) => {
    if (event.pointerType === "touch" || pinned) return;
    const button = event.target.closest(buttonSelector);
    if (button === trigger || panel.contains(event.target)) clearTimeout(hideTimer);
    if (button && button !== trigger) open(button, false);
  });
  document.addEventListener("pointerout", (event) => {
    if (!trigger || pinned || event.pointerType === "touch") return;
    const inHelp = (node) => trigger.contains(node) || panel.contains(node);
    if (inHelp(event.target) && !inHelp(event.relatedTarget)) {
      clearTimeout(hideTimer);
      hideTimer = setTimeout(close, 180);
    }
  });
  document.addEventListener("click", (event) => {
    const button = event.target.closest(buttonSelector);
    if (button && !(button === trigger && pinned)) {
      open(button, true);
      if (event.detail === 0 && !panel.hidden) panel.focus({ preventScroll: true });
    } else if (!panel.contains(event.target) && trigger) {
      close();
    }
  });
  document.addEventListener("keydown", (event) => {
    if (event.key !== "Escape" || !trigger) return;
    event.preventDefault();
    if (document.activeElement === panel) trigger.focus({ preventScroll: true });
    close();
  });
  document.addEventListener("focusin", (event) => {
    if (pinned && event.target !== trigger && event.target !== panel) close();
  });

  window.addEventListener("scroll", position, { capture: true, passive: true });
  window.addEventListener("resize", position);
  const observer = new MutationObserver(() => {
    if (trigger && (!trigger.getClientRects().length ||
      HELP_TOPICS[trigger.dataset.macroHelp]?.[0] !== title.textContent)) close();
  });
  for (const id of ["macroPulseBar", "macroMarketProxyGrid", "macroCalendarGrid"]) {
    observer.observe(document.getElementById(id), { childList: true });
  }
  observer.observe(document.getElementById("viewMacro"), { attributes: true, attributeFilter: ["style"] });
  observer.observe(document.getElementById("filingHelpButton"), { attributes: true, attributeFilter: ["hidden", "data-macro-help"] });
  observer.observe(document.getElementById("viewForm4"), { attributes: true, attributeFilter: ["style"] });
  observer.observe(document.getElementById("view13F"), { attributes: true, attributeFilter: ["style", "data-loading"] });
  observer.observe(document.querySelector("#holdingsTable thead"), { subtree: true, attributes: true, attributeFilter: ["style"] });
  observer.observe(document.getElementById("stockModal"), { attributes: true, attributeFilter: ["class"] });
}

let MACRO_DATA = null;
let macroSnapshotLoad = null;
state.macroCalFilter = "ALL";

function fetchMacroSnapshot() {
  if (!macroSnapshotLoad) {
    const file = "latest_macro_indicators.json";
    const isMacro = snapshot => snapshot?.schemaVersion === 2;
    macroSnapshotLoad = Promise.all([
      loadDashboardSnapshot(file, 5000, isMacro),
      loadRefreshedSnapshot(file, isMacro)
    ]).then(([local, refreshed]) => refreshed && (!local || refreshed.collectedAt > local.collectedAt) ? refreshed : local)
      .finally(() => { macroSnapshotLoad = null; });
  }
  return macroSnapshotLoad;
}

function renderMacroPulseBar() {
  const bar = document.getElementById("macroPulseBar");
  if (!bar || !MACRO_DATA) return;

  const fed = MACRO_DATA.fedRate || {};
  const cpi = macroCpiSummary(MACRO_DATA);
  const spread = (MACRO_DATA.treasury && MACRO_DATA.treasury.spread10Y_13W) || {};
  const calendar = upcomingMacroEvents(MACRO_DATA);
  const fedGap = MACRO_DATA.benchmarks?.fedRate?.gapToNeutral;

  // 가장 임박한 주요 이벤트 찾기
  const nearest = calendar[0];

  const spreadValStr = Number.isFinite(spread.spread) ? (spread.spread >= 0 ? `+${spread.spread.toFixed(2)}%p` : `${spread.spread.toFixed(2)}%p`) : "확인 불가";

  let ddayBadgeHtml = "";
  if (nearest) {
    const isFed = nearest.category === "FED";
    const dotClass = isFed ? "red" : (nearest.daysDiff <= 5 ? "orange" : "");
    ddayBadgeHtml = `
      <div class="macro-pulse-dday-badge ${isFed ? 'fed' : ''}" title="${escapeHtml(nearest.name)} (${escapeHtml(nearest.koreaTime)} KST)">
        <span class="pulse-dot ${dotClass}"></span>
        <span>${escapeHtml(nearest.dDay)} ${escapeHtml(nearest.name)}</span>
      </div>
    `;
  }

  bar.innerHTML = `
    <div class="macro-pulse-left">
      <div class="macro-pulse-badge">
        <span class="pulse-dot"></span>
        <span>MACRO PULSE</span><small>${escapeHtml(macroFreshness(MACRO_DATA))}</small>
      </div>
      <div class="macro-pulse-items">
        <div class="macro-pulse-pill">
          <span class="pill-label">연준 금리:</span>
          ${macroHelpButton("fed", "연준 기준금리")}
          <span class="pill-val">${escapeHtml(fed.targetRange || "확인 불가")}</span>
          ${fedGap == null ? "" : `<span class="pill-sub" style="color: #ffa42b;">(중립선 ${escapeHtml(fedGap)})</span>`}
        </div>
        <div class="macro-pulse-sep"></div>
        <div class="macro-pulse-pill">
          <span class="pill-label">CPI (YoY):</span>
          ${macroHelpButton("cpi", "소비자물가지수")}
          <span class="pill-val" style="color: #c084fc;" title="${escapeHtml(cpi.detail)}">${escapeHtml(cpi.value)}</span>
        </div>
        <div class="macro-pulse-sep"></div>
        <div class="macro-pulse-pill">
          <span class="pill-label">10Y-3M 스프레드:</span>
          ${macroHelpButton("spread", "장단기 금리차")}
          <span class="pill-val" style="color: ${spread.spread >= 0 ? '#1ed760' : '#f3727f'};">${spreadValStr}</span>
          <span class="pill-sub">(${!Number.isFinite(spread.spread) ? '확인 불가' : spread.spread >= 0 ? '양의 스프레드' : '음의 스프레드'})</span>
        </div>
      </div>
    </div>
    <div class="macro-pulse-right">
      ${ddayBadgeHtml}
      <span class="macro-pulse-action">기준선 브리핑 ↗</span>
    </div>
  `;
}

async function loadAndRenderMacro() {
  if (!MACRO_DATA) {
    const snapshot = await fetchMacroSnapshot();
    if (snapshot && !MACRO_DATA) MACRO_DATA = normalizeMacroData(snapshot);
  }
  if (!MACRO_DATA) {
    renderMacroCalendar();
    return;
  }

  renderMacroPulseBar();

  // 1. 4대 요약 카드 렌더링 (공식 기준선과의 팩트 갭 표시)
  const fed = MACRO_DATA.fedRate || {};
  const cpi = macroCpiSummary(MACRO_DATA);
  const labor = MACRO_DATA.labor || {};
  const treasury = MACRO_DATA.treasury || {};
  const spread = treasury.spread10Y_13W || {};
  const b = MACRO_DATA.benchmarks || {};
  const sources = MACRO_DATA.sources || {};

  const fedEl = document.getElementById("macroFedTarget");
  const fedSubEl = document.getElementById("macroFedSub");
  if (fedEl) fedEl.innerText = fed.targetRange || "확인 불가";
  if (fedSubEl) {
    const fedGap = b.fedRate?.gapToNeutral;
    const neutral = fedGap == null ? "" : `중립금리 참고값 대비 ${fedGap} · `;
    fedSubEl.innerText = [`${neutral}실효금리(EFFR) ${fed.effr || "확인 불가"}`, sources.nyFed?.asOf,
      macroSourceStatus([sources.nyFed], Boolean(fed.targetRange))].filter(Boolean).join(' · ');
  }

  const cpiEl = document.getElementById("macroCpiVal");
  const cpiSubEl = document.getElementById("macroCpiSub");
  if (cpiEl) cpiEl.innerText = cpi.value;
  if (cpiSubEl) cpiSubEl.innerText = cpi.detail;

  const unempEl = document.getElementById("macroUnemploymentVal");
  const unempSubEl = document.getElementById("macroUnemploymentSub");
  if (unempEl) unempEl.innerText = labor.unemploymentRate || "확인 불가";
  if (unempSubEl) unempSubEl.innerText = [labor.period,
    macroSourceStatus([sources.blsLabor], Boolean(labor.unemploymentRate)), '미 노동통계국(BLS)'].filter(Boolean).join(' · ');

  const spreadEl = document.getElementById("macroSpreadVal");
  const spreadSubEl = document.getElementById("macroSpreadSub");
  const spreadVal = Number.isFinite(spread.spread) ? spread.spread : NaN;
  if (spreadEl) {
    spreadEl.innerText = !Number.isFinite(spreadVal) ? "확인 불가" : spreadVal >= 0 ? `+${spreadVal.toFixed(2)}%p` : `${spreadVal.toFixed(2)}%p`;
    spreadEl.className = `metric-value ${spreadVal >= 0 ? 'text-green' : 'text-red'}`;
  }
  if (spreadSubEl) {
    spreadSubEl.innerText = [spread.desc || "10년물과 3개월물 수익률 비교", spread.asOf,
      macroSourceStatus([sources.yield10Y, sources.yield13W], Number.isFinite(spreadVal))].filter(Boolean).join(' · ');
  }

  // 2. 공식 기준선 팩트 대조 카드 렌더링
  renderMacroBenchmarks();

  // 3. 거시 시각화 차트 렌더링 (수익률 곡선 SVG & 5대 기준선 계량 갭 차트)
  renderMacroCharts();

  // 4. 시장 프록시 그리드 렌더링
  renderMacroMarketProxies();

  // 5. 거시경제 캘린더 & D-Day 렌더링
  renderMacroCalendar();
}

function renderMacroBenchmarks() {
  const container = document.getElementById('macroBenchmarkGrid');
  if (container) container.textContent = '고정 예시값 기반 기준선 해석은 표시하지 않습니다. 실제 관측 지표와 출처를 확인하세요.';
}

let macroChartState = {
  yieldPeriod: '6M',
  spreadPeriod: '6M'
};

function getFilteredTreasuryData(period) {
  if (!MACRO_DATA || !MACRO_DATA.timeSeries || !Array.isArray(MACRO_DATA.timeSeries.treasuryDaily)) {
    return [];
  }
  const list = MACRO_DATA.timeSeries.treasuryDaily.filter(d => typeof d.date === "string" && [d.y3m, d.y5y, d.y10y, d.spread].every(Number.isFinite));
  if (!list.length) return [];
  let count = list.length;
  if (period === '1M') count = 21;
  else if (period === '3M') count = 63;
  else if (period === '6M') count = 126;
  else if (period === '1Y') count = list.length;
  return list.slice(-count);
}

function renderMacroCharts() {
  if (!MACRO_DATA) return;
  renderYieldTimeSeriesChart(macroChartState.yieldPeriod);
  renderSpreadTimeSeriesChart(macroChartState.spreadPeriod);
  initMacroChartTabEvents();
  setupMacroChartResize();
}

let macroResizeObserver = null;
function setupMacroChartResize() {
  if (macroResizeObserver) return;
  if (typeof ResizeObserver === "undefined") return;

  const c1 = document.getElementById("yieldTimeSeriesContainer");
  const c2 = document.getElementById("spreadTimeSeriesContainer");
  if (!c1 && !c2) return;

  let rafId = null;
  macroResizeObserver = new ResizeObserver(() => {
    if (rafId) cancelAnimationFrame(rafId);
    rafId = requestAnimationFrame(() => {
      const vMacro = document.getElementById("viewMacro");
      if (vMacro && vMacro.style.display !== "none" && c1 && c1.clientWidth > 50) {
        renderYieldTimeSeriesChart(macroChartState.yieldPeriod);
        renderSpreadTimeSeriesChart(macroChartState.spreadPeriod);
      }
    });
  });

  if (c1) macroResizeObserver.observe(c1);
  if (c2) macroResizeObserver.observe(c2);
}

function initMacroChartTabEvents() {
  const yieldTabs = document.querySelectorAll("#yieldPeriodTabs .period-btn");
  yieldTabs.forEach(btn => {
    btn.onclick = (e) => {
      e.stopPropagation();
      yieldTabs.forEach(b => b.classList.remove("active"));
      btn.classList.add("active");
      macroChartState.yieldPeriod = btn.dataset.period;
      renderYieldTimeSeriesChart(macroChartState.yieldPeriod);
    };
  });

  const spreadTabs = document.querySelectorAll("#spreadPeriodTabs .period-btn");
  spreadTabs.forEach(btn => {
    btn.onclick = (e) => {
      e.stopPropagation();
      spreadTabs.forEach(b => b.classList.remove("active"));
      btn.classList.add("active");
      macroChartState.spreadPeriod = btn.dataset.period;
      renderSpreadTimeSeriesChart(macroChartState.spreadPeriod);
    };
  });
}

function renderYieldTimeSeriesChart(period = '6M') {
  const container = document.getElementById("yieldTimeSeriesContainer");
  if (!container || !MACRO_DATA) return;

  ["legendY3M", "legendY5Y", "legendY10Y"].forEach(id => { const el = document.getElementById(id); if (el) el.innerText = "-"; });
  const data = getFilteredTreasuryData(period);
  if (!data.length) {
    container.innerHTML = `<div style="display:flex;align-items:center;justify-content:center;height:100%;color:#888;font-size:12px;">국채 시계열 데이터가 없습니다.</div>`;
    return;
  }

  const latest = data[data.length - 1];
  const legY3M = document.getElementById("legendY3M");
  const legY5Y = document.getElementById("legendY5Y");
  const legY10Y = document.getElementById("legendY10Y");
  if (legY3M && typeof latest.y3m === 'number') legY3M.innerText = `${latest.y3m.toFixed(2)}%`;
  if (legY5Y && typeof latest.y5y === 'number') legY5Y.innerText = `${latest.y5y.toFixed(2)}%`;
  if (legY10Y && typeof latest.y10y === 'number') legY10Y.innerText = `${latest.y10y.toFixed(2)}%`;

  // 컨테이너 실제 픽셀 크기 측정 (비정상 가로 늘어남/왜곡 방지)
  const width = Math.max(container.clientWidth || 560, 320);
  const height = Math.max(container.clientHeight || 248, 180);

  const padL = 48, padR = 20, padT = 20, padB = 28;
  const chartW = width - padL - padR;
  const chartH = height - padT - padB;

  const allY = data.flatMap(d => [d.y3m, d.y5y, d.y10y]).filter(v => typeof v === 'number' && !isNaN(v));
  const minVal = Math.min(...allY);
  const maxVal = Math.max(...allY);
  const minY = Math.max(0, Math.floor((minVal - 0.15) * 2) / 2);
  const maxY = Math.ceil((maxVal + 0.15) * 2) / 2;
  const rangeY = Math.max(maxY - minY, 0.6);

  const getX = (i) => padL + (i / Math.max(data.length - 1, 1)) * chartW;
  const getY = (val) => padT + chartH - ((val - minY) / rangeY) * chartH;

  const steps = 4;
  let gridSvg = '';
  for (let s = 0; s <= steps; s++) {
    const tickVal = minY + (rangeY * s) / steps;
    const tickY = getY(tickVal);
    gridSvg += `
      <line x1="${padL}" y1="${tickY.toFixed(1)}" x2="${padL + chartW}" y2="${tickY.toFixed(1)}" stroke="rgba(255,255,255,0.06)" stroke-width="1" ${s > 0 && s < steps ? 'stroke-dasharray="3,3"' : ''} />
      <text x="${padL - 8}" y="${(tickY + 3.5).toFixed(1)}" fill="#8e8e93" font-size="10" font-weight="500" text-anchor="end">${tickVal.toFixed(1)}%</text>
    `;
  }

  let dateTicksSvg = '';
  const xCount = Math.min(5, data.length);
  for (let k = 0; k < xCount; k++) {
    const idx = Math.min(Math.round((k / Math.max(xCount - 1, 1)) * (data.length - 1)), data.length - 1);
    const d = data[idx];
    const posX = getX(idx);
    const dateStr = d.date.substring(2); // '26-03-13'
    dateTicksSvg += `
      <line x1="${posX.toFixed(1)}" y1="${padT + chartH}" x2="${posX.toFixed(1)}" y2="${padT + chartH + 4}" stroke="rgba(255,255,255,0.15)" stroke-width="1" />
      <text x="${posX.toFixed(1)}" y="${(padT + chartH + 18).toFixed(1)}" fill="#8e8e93" font-size="10" font-weight="500" text-anchor="${k === 0 ? 'start' : k === xCount - 1 ? 'end' : 'middle'}">${escapeHtml(dateStr)}</text>
    `;
  }

  const path3M = data.map((d, i) => `${i === 0 ? 'M' : 'L'} ${getX(i).toFixed(1)} ${getY(d.y3m).toFixed(1)}`).join(' ');
  const path5Y = data.map((d, i) => `${i === 0 ? 'M' : 'L'} ${getX(i).toFixed(1)} ${getY(d.y5y).toFixed(1)}`).join(' ');
  const path10Y = data.map((d, i) => `${i === 0 ? 'M' : 'L'} ${getX(i).toFixed(1)} ${getY(d.y10y).toFixed(1)}`).join(' ');

  container.innerHTML = `
    <svg id="yieldChartSvg" viewBox="0 0 ${width} ${height}" width="100%" height="100%">
      <!-- 그리드 & Y 라벨 -->
      ${gridSvg}
      <!-- X축 날짜 틱 -->
      ${dateTicksSvg}

      <!-- 3M 국채금리 (단기: 하늘색, 슬림 1.5px) -->
      <path d="${path3M}" fill="none" stroke="#38bdf8" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" />

      <!-- 5Y 국채금리 (중기: 황색, 슬림 1.5px) -->
      <path d="${path5Y}" fill="none" stroke="#f59e0b" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" />

      <!-- 10Y 국채금리 (장기: 깔끔한 에메랄드 그린, 슬림 1.5px, 형광 필터 제거) -->
      <path d="${path10Y}" fill="none" stroke="#10b981" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" />

      <!-- 크로스헤어 그룹 -->
      <g id="yieldCrossGroup" style="display: none;">
        <line id="yieldCrossLine" x1="0" y1="${padT}" x2="0" y2="${padT + chartH}" stroke="rgba(255,255,255,0.25)" stroke-width="1" stroke-dasharray="3,3" />
        <circle id="yieldDot3M" r="3.5" fill="#38bdf8" stroke="#181818" stroke-width="1.5" />
        <circle id="yieldDot5Y" r="3.5" fill="#f59e0b" stroke="#181818" stroke-width="1.5" />
        <circle id="yieldDot10Y" r="3.5" fill="#10b981" stroke="#181818" stroke-width="1.5" />
      </g>

      <!-- 마우스 감지 투명 오버레이 -->
      <rect id="yieldMouseOverlay" x="${padL}" y="${padT}" width="${chartW}" height="${chartH}" fill="transparent" style="cursor: crosshair;" />
    </svg>
    <div class="chart-tooltip-floating" id="yieldFloatingTooltip" style="display: none;"></div>
  `;

  const overlay = container.querySelector("#yieldMouseOverlay");
  const crossGroup = container.querySelector("#yieldCrossGroup");
  const crossLine = container.querySelector("#yieldCrossLine");
  const dot3M = container.querySelector("#yieldDot3M");
  const dot5Y = container.querySelector("#yieldDot5Y");
  const dot10Y = container.querySelector("#yieldDot10Y");
  const tooltip = container.querySelector("#yieldFloatingTooltip");

  if (overlay) {
    overlay.onmousemove = (e) => {
      const rect = overlay.getBoundingClientRect();
      const mouseX = e.clientX - rect.left;
      const ratio = Math.min(Math.max(mouseX / rect.width, 0), 1);
      const idx = Math.min(Math.round(ratio * (data.length - 1)), data.length - 1);
      const d = data[idx];
      if (!d) return;

      const px = getX(idx);
      const py3M = getY(d.y3m);
      const py5Y = getY(d.y5y);
      const py10Y = getY(d.y10y);

      crossGroup.style.display = "block";
      crossLine.setAttribute("x1", px);
      crossLine.setAttribute("x2", px);
      dot3M.setAttribute("cx", px);
      dot3M.setAttribute("cy", py3M);
      dot5Y.setAttribute("cx", px);
      dot5Y.setAttribute("cy", py5Y);
      dot10Y.setAttribute("cx", px);
      dot10Y.setAttribute("cy", py10Y);

      if (legY3M) legY3M.innerText = `${d.y3m.toFixed(2)}%`;
      if (legY5Y) legY5Y.innerText = `${d.y5y.toFixed(2)}%`;
      if (legY10Y) legY10Y.innerText = `${d.y10y.toFixed(2)}%`;

      if (tooltip) {
        tooltip.style.display = "flex";
        tooltip.innerHTML = `
          <span class="date-tag">${escapeHtml(d.date)}</span>
          <span class="val-tag" style="color:#38bdf8;">3M: ${d.y3m.toFixed(2)}%</span>
          <span class="val-tag" style="color:#f59e0b;">5Y: ${d.y5y.toFixed(2)}%</span>
          <span class="val-tag" style="color:#10b981;">10Y: ${d.y10y.toFixed(2)}%</span>
        `;
        const containerRect = container.getBoundingClientRect();
        let leftPos = px - 70;
        leftPos = Math.max(10, Math.min(leftPos, containerRect.width - 240));
        tooltip.style.left = `${leftPos}px`;
      }
    };

    overlay.onmouseleave = () => {
      crossGroup.style.display = "none";
      if (tooltip) tooltip.style.display = "none";
      if (legY3M && latest.y3m) legY3M.innerText = `${latest.y3m.toFixed(2)}%`;
      if (legY5Y && latest.y5y) legY5Y.innerText = `${latest.y5y.toFixed(2)}%`;
      if (legY10Y && latest.y10y) legY10Y.innerText = `${latest.y10y.toFixed(2)}%`;
    };
  }
}

function renderSpreadTimeSeriesChart(period = '6M') {
  const container = document.getElementById("spreadTimeSeriesContainer");
  if (!container || !MACRO_DATA) return;

  ["legendSpreadVal"].forEach(id => { const el = document.getElementById(id); if (el) el.innerText = "-"; });
  const data = getFilteredTreasuryData(period);
  if (!data.length) {
    container.innerHTML = `<div style="display:flex;align-items:center;justify-content:center;height:100%;color:#888;font-size:12px;">스프레드 시계열 데이터가 없습니다.</div>`;
    return;
  }

  const latest = data[data.length - 1];
  const legSpread = document.getElementById("legendSpreadVal");
  if (legSpread && typeof latest.spread === 'number') {
    const s = latest.spread;
    legSpread.innerText = (s >= 0 ? '+' : '') + s.toFixed(2) + '%p';
    legSpread.className = s >= 0 ? 'text-green' : 'text-red';
  }

  // 컨테이너 실제 픽셀 크기 측정 (비정상 가로 늘어남/왜곡 방지)
  const width = Math.max(container.clientWidth || 560, 320);
  const height = Math.max(container.clientHeight || 248, 180);

  const padL = 50, padR = 20, padT = 20, padB = 28;
  const chartW = width - padL - padR;
  const chartH = height - padT - padB;

  const spreads = data.map(d => d.spread).filter(v => typeof v === 'number' && !isNaN(v));
  const minSp = Math.min(...spreads);
  const maxSp = Math.max(...spreads);
  const minY = Math.floor((Math.min(minSp, -0.05) - 0.2) * 2) / 2;
  const maxY = Math.ceil((Math.max(maxSp, 0.2) + 0.2) * 2) / 2;
  const rangeY = Math.max(maxY - minY, 0.6);

  const getX = (i) => padL + (i / Math.max(data.length - 1, 1)) * chartW;
  const getY = (val) => padT + chartH - ((val - minY) / rangeY) * chartH;
  const zeroY = getY(0.0);

  const steps = 4;
  let gridSvg = '';
  for (let s = 0; s <= steps; s++) {
    const tickVal = minY + (rangeY * s) / steps;
    const tickY = getY(tickVal);
    gridSvg += `
      <line x1="${padL}" y1="${tickY.toFixed(1)}" x2="${padL + chartW}" y2="${tickY.toFixed(1)}" stroke="rgba(255,255,255,0.06)" stroke-width="1" ${s > 0 && s < steps ? 'stroke-dasharray="3,3"' : ''} />
      <text x="${padL - 8}" y="${(tickY + 3.5).toFixed(1)}" fill="#8e8e93" font-size="10" font-weight="500" text-anchor="end">${(tickVal >= 0 ? '+' : '') + tickVal.toFixed(1)}%p</text>
    `;
  }

  let dateTicksSvg = '';
  const xCount = Math.min(5, data.length);
  for (let k = 0; k < xCount; k++) {
    const idx = Math.min(Math.round((k / Math.max(xCount - 1, 1)) * (data.length - 1)), data.length - 1);
    const d = data[idx];
    const posX = getX(idx);
    const dateStr = d.date.substring(2);
    dateTicksSvg += `
      <line x1="${posX.toFixed(1)}" y1="${padT + chartH}" x2="${posX.toFixed(1)}" y2="${padT + chartH + 4}" stroke="rgba(255,255,255,0.15)" stroke-width="1" />
      <text x="${posX.toFixed(1)}" y="${(padT + chartH + 18).toFixed(1)}" fill="#8e8e93" font-size="10" font-weight="500" text-anchor="${k === 0 ? 'start' : k === xCount - 1 ? 'end' : 'middle'}">${escapeHtml(dateStr)}</text>
    `;
  }

  const pathSpread = data.map((d, i) => `${i === 0 ? 'M' : 'L'} ${getX(i).toFixed(1)} ${getY(d.spread).toFixed(1)}`).join(' ');
  const lastX = getX(data.length - 1).toFixed(1);
  const firstX = getX(0).toFixed(1);
  const areaSpread = `${pathSpread} L ${lastX} ${zeroY.toFixed(1)} L ${firstX} ${zeroY.toFixed(1)} Z`;

  container.innerHTML = `
    <svg id="spreadChartSvg" viewBox="0 0 ${width} ${height}" width="100%" height="100%">
      <defs>
        <linearGradient id="spreadAreaGrad" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stop-color="#10b981" stop-opacity="0.12"/>
          <stop offset="100%" stop-color="#10b981" stop-opacity="0.00"/>
        </linearGradient>
      </defs>
      <!-- 그리드 & Y 라벨 -->
      ${gridSvg}
      <!-- X축 날짜 틱 -->
      ${dateTicksSvg}

      <!-- 0.00%p 역전 기준선 (빨간색 얇은 점선) -->
      <line x1="${padL}" y1="${zeroY.toFixed(1)}" x2="${padL + chartW}" y2="${zeroY.toFixed(1)}" stroke="#ef4444" stroke-width="1" stroke-dasharray="4,4" opacity="0.85" />
      <text x="${padL + chartW - 4}" y="${(zeroY - 5).toFixed(1)}" fill="#ef4444" font-size="10" font-weight="600" text-anchor="end">0.00%p 역전 기준선</text>

      <!-- 스프레드 영역 채우기 (은은한 그라데이션) -->
      <path d="${areaSpread}" fill="url(#spreadAreaGrad)" />

      <!-- 스프레드 본체 라인 (슬림 1.5px, 에메랄드 그린, 형광 필터 제거) -->
      <path d="${pathSpread}" fill="none" stroke="#10b981" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" />

      <!-- 크로스헤어 그룹 -->
      <g id="spreadCrossGroup" style="display: none;">
        <line id="spreadCrossLine" x1="0" y1="${padT}" x2="0" y2="${padT + chartH}" stroke="rgba(255,255,255,0.25)" stroke-width="1" stroke-dasharray="3,3" />
        <circle id="spreadCrossDot" r="3.5" fill="#10b981" stroke="#181818" stroke-width="1.5" />
      </g>

      <!-- 마우스 감지 투명 오버레이 -->
      <rect id="spreadMouseOverlay" x="${padL}" y="${padT}" width="${chartW}" height="${chartH}" fill="transparent" style="cursor: crosshair;" />
    </svg>
    <div class="chart-tooltip-floating" id="spreadFloatingTooltip" style="display: none;"></div>
  `;

  const overlay = container.querySelector("#spreadMouseOverlay");
  const crossGroup = container.querySelector("#spreadCrossGroup");
  const crossLine = container.querySelector("#spreadCrossLine");
  const crossDot = container.querySelector("#spreadCrossDot");
  const tooltip = container.querySelector("#spreadFloatingTooltip");

  if (overlay) {
    overlay.onmousemove = (e) => {
      const rect = overlay.getBoundingClientRect();
      const mouseX = e.clientX - rect.left;
      const ratio = Math.min(Math.max(mouseX / rect.width, 0), 1);
      const idx = Math.min(Math.round(ratio * (data.length - 1)), data.length - 1);
      const d = data[idx];
      if (!d) return;

      const px = getX(idx);
      const py = getY(d.spread);

      crossGroup.style.display = "block";
      crossLine.setAttribute("x1", px);
      crossLine.setAttribute("x2", px);
      crossDot.setAttribute("cx", px);
      crossDot.setAttribute("cy", py);
      crossDot.setAttribute("fill", d.spread >= 0 ? "#10b981" : "#ef4444");

      const sign = d.spread >= 0 ? '+' : '';
      const spreadStr = `${sign}${d.spread.toFixed(2)}%p`;
      if (legSpread) {
        legSpread.innerText = spreadStr;
        legSpread.className = d.spread >= 0 ? "text-green" : "text-red";
      }

      if (tooltip) {
        tooltip.style.display = "flex";
        const statusText = d.spread < 0 
          ? '<span style="color:#ef4444;margin-left:6px;font-weight:700;">(역전 경고)</span>' 
          : '<span style="color:#10b981;margin-left:6px;font-weight:700;">(정상 우상향)</span>';
        tooltip.innerHTML = `
          <span class="date-tag">${escapeHtml(d.date)}</span>
          <span class="val-tag" style="color:${d.spread >= 0 ? '#10b981' : '#ef4444'};">스프레드: ${spreadStr}</span>
          ${statusText}
        `;
        const containerRect = container.getBoundingClientRect();
        let leftPos = px - 80;
        leftPos = Math.max(10, Math.min(leftPos, containerRect.width - 250));
        tooltip.style.left = `${leftPos}px`;
      }
    };

    overlay.onmouseleave = () => {
      crossGroup.style.display = "none";
      if (tooltip) tooltip.style.display = "none";
      if (legSpread && typeof latest.spread === 'number') {
        const s = latest.spread;
        legSpread.innerText = (s >= 0 ? '+' : '') + s.toFixed(2) + '%p';
        legSpread.className = s >= 0 ? 'text-green' : 'text-red';
      }
    };
  }
}

function renderMacroMarketProxies() {
  const container = document.getElementById("macroMarketProxyGrid");
  if (!container || !MACRO_DATA) return;

  const treasury = MACRO_DATA.treasury || {};
  const cm = MACRO_DATA.commoditiesAndFx || {};

  const items = [
    {
      label: "미국 10년물 국채",
      help: "yield10Y",
      val: Number.isFinite(treasury.yield10Y?.val) ? `${treasury.yield10Y.val.toFixed(2)}%` : "확인 불가",
      chg: Number.isFinite(treasury.yield10Y?.val) ? treasury.yield10Y.change : null,
      desc: "글로벌 자산 가격 할인율(무위험 수익률 척도)"
    },
    {
      label: "미국 3개월물 T-Bill",
      help: "yield3M",
      val: Number.isFinite(treasury.yield13W?.val) ? `${treasury.yield13W.val.toFixed(2)}%` : "확인 불가",
      chg: Number.isFinite(treasury.yield13W?.val) ? treasury.yield13W.change : null,
      desc: "단기 기준금리 및 현금성 자산 벤치마크"
    },
    {
      label: "미국 5년물 국채",
      help: "yield5Y",
      val: Number.isFinite(treasury.yield5Y?.val) ? `${treasury.yield5Y.val.toFixed(2)}%` : "확인 불가",
      chg: Number.isFinite(treasury.yield5Y?.val) ? treasury.yield5Y.change : null,
      desc: "중기 경제 성장 및 인플레이션 기대치"
    },
    {
      label: "달러 인덱스 (DXY)",
      help: "dxy",
      val: Number.isFinite(cm.dxy?.val) ? `${cm.dxy.val.toFixed(2)}` : "확인 불가",
      chg: Number.isFinite(cm.dxy?.val) ? cm.dxy.change : null,
      desc: "주요 6개 통화 대비 달러화 가치 (글로벌 유동성)"
    },
    {
      label: "WTI 국제유가",
      help: "wti",
      val: Number.isFinite(cm.wtiOil?.val) ? `$${cm.wtiOil.val.toFixed(2)}` : "확인 불가",
      chg: Number.isFinite(cm.wtiOil?.val) ? cm.wtiOil.change : null,
      desc: "원유 배럴당 가격 (헤드라인 물가 직결)"
    },
    {
      label: "국제 금 시세",
      help: "gold",
      val: Number.isFinite(cm.gold?.val) ? `$${cm.gold.val.toLocaleString()}` : "확인 불가",
      chg: Number.isFinite(cm.gold?.val) ? cm.gold.change : null,
      desc: "대표 안전자산 및 통화가치 하락 헷지 수단"
    }
  ];

  container.innerHTML = items.map(it => {
    const chgClass = it.chg > 0 ? "up" : (it.chg < 0 ? "down" : "");
    const chgSign = !Number.isFinite(it.chg) ? "확인 불가" : it.chg > 0 ? `+${it.chg}%` : (it.chg < 0 ? `${it.chg}%` : "0.0%");
    return `
      <div class="proxy-card">
        <div class="macro-help-heading">
          <span class="proxy-label">${it.label}</span>
          ${macroHelpButton(it.help, it.label)}
        </div>
        <div class="proxy-value-row">
          <span class="proxy-val">${it.val}</span>
          <span class="proxy-chg ${chgClass}">${chgSign}</span>
        </div>
        <span class="proxy-desc">${it.desc}</span>
      </div>
    `;
  }).join("");
}

function upcomingMacroEvents(data, now = Date.now()) {
  const koreanOffset = 9 * 3600000;
  const dayMs = 86400000;
  const today = Math.floor((now + koreanOffset) / dayMs);
  const calendar = Array.isArray(data?.calendar) ? data.calendar : [];
  const sourceUrl = /^https:\/\/(?:www\.federalreserve\.gov\/monetarypolicy\/fomccalendars\.htm|www\.bls\.gov\/schedule\/20\d{2}\/home\.htm|fred\.stlouisfed\.org\/releases\/calendar\?rid=(?:10|50)&y=20\d{2})$/;
  const events = [];
  for (const event of calendar) {
    if (!event || typeof event.name !== "string" || !["FED", "INFLATION", "LABOR"].includes(event.category) ||
        !sourceUrl.test(event.sourceUrl) || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/.test(event.releaseAt)) continue;
    const timestamp = Date.parse(event.releaseAt);
    if (!Number.isFinite(timestamp) || timestamp < now) continue;
    const daysDiff = Math.floor((timestamp + koreanOffset) / dayMs) - today;
    if (daysDiff > 90) continue;
    const koreaTime = new Date(timestamp + koreanOffset).toISOString().slice(0, 16).replace("T", " ");
    events.push({ ...event, timestamp, koreaTime, daysDiff, dDay: daysDiff === 0 ? "D-Day" : `D-${daysDiff}` });
  }
  return events.sort((a, b) => a.timestamp - b.timestamp);
}

function renderMacroCalendar() {
  const container = document.getElementById("macroCalendarGrid");
  if (!container) return;

  const calendar = upcomingMacroEvents(MACRO_DATA);
  const categories = { FED: "연준 FOMC", INFLATION: "물가 지표", LABOR: "고용 지표" };
  const filter = state.macroCalFilter || "ALL";
  const filtered = filter === "ALL" ? calendar : calendar.filter(event => event.category === filter);
  for (const [id, category] of [["All", "ALL"], ["Fed", "FED"], ["Inf", "INFLATION"], ["Lab", "LABOR"]]) {
    const count = document.getElementById("macroCalCount" + id);
    if (count) count.textContent = category === "ALL" ? calendar.length : calendar.filter(event => event.category === category).length;
  }
  const sourceNames = { calendarFomc: "FOMC", calendarCpi: "CPI", calendarLabor: "고용" };
  const failed = Object.keys(sourceNames).filter(key => MACRO_DATA?.sources?.[key]?.fetchStatus !== "success");
  const status = document.getElementById("macroCalendarStatus");
  if (status) {
    const saved = calendar.filter(event => MACRO_DATA.sources?.[event.source]?.retainedMonths?.includes(event.date.slice(0, 7)));
    status.textContent = failed.length === Object.keys(sourceNames).length && !calendar.length
      ? "공식 발표 일정을 불러오지 못했습니다."
      : failed.length ? `${failed.map(key => sourceNames[key]).join("·")} 일정 최신 확인 불가. 확인된 저장 일정이 있으면 표시합니다.`
      : saved.length ? `${saved.length}건은 공식 발표처에서 확인해 저장한 일정입니다. 변경 여부는 원문에서 확인하세요.` : "";
  }

  if (!filtered.length) {
    container.innerHTML = !calendar.length && failed.length === Object.keys(sourceNames).length ? "" :
      '<p class="card-sub">선택한 범위에 예정된 일정이 없습니다.</p>';
    return;
  }
  container.innerHTML = filtered.map(event => `
    <div class="cal-event-card">
      <div class="cal-card-top">
        <span class="cal-cat-badge ${event.category.toLowerCase()}">${categories[event.category]}</span>
        <span class="cal-dday-pill ${event.daysDiff <= 7 ? "imminent" : ""}">${event.dDay}</span>
      </div>
      <div class="cal-card-title macro-help-heading">
        ${escapeHtml(event.name)}
        ${macroHelpButton(event.category === "INFLATION" ? "cpi" : event.category, event.name)}
      </div>
      <div class="cal-card-date"><strong>${escapeHtml(event.koreaTime)}</strong> KST</div>
      ${event.category === "FED" ? `<div class="cal-card-desc">미 동부 회의 일정 ${escapeHtml(event.date)} ~ ${escapeHtml(event.releaseDate)}</div>` : ""}
      <a class="cal-source" href="${escapeHtml(event.sourceUrl)}" target="_blank" rel="noopener noreferrer">${event.category === "FED" ? "연준 일정 원문" : event.sourceUrl.startsWith("https://www.bls.gov/") ? "BLS 일정 원문" : "FRED 일정 원문"}</a>
    </div>
  `).join("");
}

function openMacroModal() {
  const modal = document.getElementById('macroModal');
  const body = document.getElementById('macroModalBody');
  if (!modal || !body) return;
  body.textContent = macroFreshness(MACRO_DATA) + '\n' + Object.entries(MACRO_DATA?.sources || {}).map(([key, source]) => `${key}: ${source.status || 'unknown'} · ${source.asOf || '관측일 없음'} · ${source.url || '출처 없음'}`).join('\n') + '\n거시경제 지표는 Macro 탭의 관측 데이터를 확인하세요. 시세가 없거나 오래된 경우 현재 시장 상황을 의미하지 않습니다.';
  modal.classList.add('active');
}

function closeMacroModal() {
  const modal = document.getElementById("macroModal");
  if (modal) modal.classList.remove("active", "show");
}

/* ==============================================================================
   📱 모바일 인터랙션 컨트롤러 (드로어 사이드바 & 하단 탭 바)
   ============================================================================== */
function initMobileInteractions() {
  const btnMenu = document.getElementById("btnMobileMenu");
  const btnClose = document.getElementById("btnSidebarClose");
  const backdrop = document.getElementById("sidebarBackdrop");
  const sidebar = document.getElementById("appSidebar");
  const btnMobileCsv = document.getElementById("btnMobileCsv");
  const btnMobileDrawerOpen = document.getElementById("btnMobileDrawerOpen");
  const bottomNav = document.getElementById("mobileBottomNav");

  function openSidebar() {
    if (sidebar) sidebar.classList.add("mobile-open");
    if (backdrop) backdrop.classList.add("active");
    document.body.style.overflow = "hidden";
  }

  function closeSidebar() {
    if (sidebar) sidebar.classList.remove("mobile-open");
    if (backdrop) backdrop.classList.remove("active");
    document.body.style.overflow = "";
  }

  if (btnMenu) btnMenu.addEventListener("click", openSidebar);
  if (btnClose) btnClose.addEventListener("click", closeSidebar);
  if (backdrop) backdrop.addEventListener("click", closeSidebar);
  if (btnMobileDrawerOpen) btnMobileDrawerOpen.addEventListener("click", openSidebar);

  if (btnMobileCsv) {
    btnMobileCsv.addEventListener("click", () => {
      const csvBtn = document.getElementById("btnExportCsv");
      if (csvBtn) csvBtn.click();
    });
  }

  // 모바일 하단 탭 바 클릭 시 해당 공시 모드로 즉시 전환
  if (bottomNav) {
    bottomNav.querySelectorAll(".mobile-nav-item[data-mode]").forEach(btn => {
      btn.addEventListener("click", () => {
        const mode = btn.dataset.mode;
        if (!mode) return;
        bottomNav.querySelectorAll(".mobile-nav-item").forEach(b => b.classList.remove("active"));
        btn.classList.add("active");
        switchFilingMode(mode);
        closeSidebar();
      });
    });
  }
}

/* ==============================================================================
   🚨 1번 기능: 2026 Q3 SEC 13F 공시 시즌 실시간 D-Day 카운트다운 타이머
   ============================================================================== */
function nextFilingDeadline(now = Date.now()) {
  // Form 13F: 45 days after quarter-end, rolled to the next business day.
  // The only regular federal holiday these four due-date windows can meet is
  // Washington's Birthday (third Monday in February). Emergency SEC closures
  // are not predicted here. Source: SEC Form 13F FAQ, questions 25/26.
  const year = new Date(now).getUTCFullYear();
  for (let y = year - 1; y <= year + 1; y++) {
    for (let q = 1; q <= 4; q++) {
      const period = new Date(Date.UTC(y, q * 3, 0));
      const due = new Date(period.getTime() + 45 * 86400000);
      while (due.getUTCDay() === 0 || due.getUTCDay() === 6 ||
        (due.getUTCMonth() === 1 && due.getUTCDay() === 1 && due.getUTCDate() >= 15 && due.getUTCDate() <= 21)) {
        due.setUTCDate(due.getUTCDate() + 1);
      }
      // These dates are in February/May/August/November; U.S. DST is in effect
      // for the May/August due dates, standard time for February/November.
      const utcHour = [4, 7].includes(due.getUTCMonth()) ? 21 : 22;
      const deadlineTime = Date.UTC(due.getUTCFullYear(), due.getUTCMonth(), due.getUTCDate(), utcHour, 30);
      if (deadlineTime > now) return {
        quarter: `${y} Q${q}`,
        periodDate: period.toISOString().slice(0, 10),
        dueDate: due.toISOString().slice(0, 10),
        deadlineTime
      };
    }
  }
  return null;
}

function initFilingDdayCountdown() {
  const banner = document.getElementById('filingDdayBanner');
  const btnClose = document.getElementById('btnDdayClose');
  const badgeEl = document.getElementById('ddayBadge');
  const chipEl = document.getElementById('ddayTimerChip');
  const titleEl = document.getElementById('ddayHeadline');
  const detailEl = document.getElementById('ddayDeadline');
  if (!banner) return;

  const hideUntil = localStorage.getItem('alpha13f_dday_hide_until');
  if (hideUntil && Date.now() < Number(hideUntil)) {
    banner.style.display = 'none';
    return;
  }
  if (btnClose) btnClose.addEventListener('click', () => {
    banner.style.display = 'none';
    localStorage.setItem('alpha13f_dday_hide_until', Date.now() + 86400000);
  });

  function tick() {
    const now = Date.now();
    const upcoming = nextFilingDeadline(now);
    if (!upcoming) { banner.style.display = 'none'; return; }
    const diff = upcoming.deadlineTime - now;
    const days = Math.floor(diff / 86400000);
    const hours = Math.floor((diff % 86400000) / 3600000);
    const mins = Math.floor((diff % 3600000) / 60000);
    const secs = Math.floor((diff % 60000) / 1000);
    if (titleEl) titleEl.innerText = `${upcoming.quarter} SEC 13F 제출 마감`;
    if (detailEl) detailEl.innerText = `${upcoming.periodDate} 보유분의 일반 제출 마감은 ${upcoming.dueDate} 오후 5:30 (미 동부시간)입니다.`;
    if (badgeEl) badgeEl.innerText = days ? `D-${days}` : 'D-DAY';
    if (chipEl) chipEl.innerText = `${days}일 ${String(hours).padStart(2, '0')}시간 ${String(mins).padStart(2, '0')}분 ${String(secs).padStart(2, '0')}초 남음`;
  }
  tick();
  setInterval(tick, 1000);
}

/* ==============================================================================
   🏆 3번 기능: 월가 큰손 집중 매수 (Smart Money Consensus) TOP 5 위젯
   ============================================================================== */
let CURRENT_CONSENSUS_TYPE = "HOLDERS";

function initConsensusTabs() {
  const wrap = document.getElementById("consensusToggleTabs");
  if (!wrap) return;
  wrap.querySelectorAll(".consensus-tab-btn").forEach(btn => {
    btn.addEventListener("click", () => {
      wrap.querySelectorAll(".consensus-tab-btn").forEach(b => b.classList.remove("active"));
      btn.classList.add("active");
      renderConsensusWidget(btn.dataset.type);
    });
  });
}

function renderConsensusWidget(forceType) {
  if (forceType) CURRENT_CONSENSUS_TYPE = forceType;
  const grid = document.getElementById("consensusCardsGrid");
  if (!grid || !RAW_HOLDINGS || RAW_HOLDINGS.length === 0) return;

  const stats = Object.create(null);

  const scope = document.getElementById("consensusScope");
  if (scope) {
    const period = state.reportPeriod13F;
    scope.textContent = period
      ? `보유 기준일 ${period} · ${GURU_DATABASE.__GRAND_TOTAL__.fund}의 보고 법인 수 또는 주식 평가액 순위입니다.`
      : "확인된 43/50 추적명(42개 SEC 신고 법인) 부분집합의 보고 법인 수 또는 주식 평가액 순위입니다. 공동 매수나 이번 분기 매수 확대를 의미하지 않으며, 운용사별 보유 기준일이 다를 수 있습니다.";
  }

  form13FHoldingRows().forEach((item, rowIndex) => {
    if (!SEC_DISPLAY || !verifiedDisplayRow(item) || (item.schemaVersion !== 3 && isDerivativeOrOption(item.name, item.ticker, item.titleOfClass, item))) return;
    const baseTicker = getMappedTicker(item.name, item.ticker, item.cusip, item.shareType, item.putCall || item.optionType);
    if (!baseTicker || baseTicker === "UNKNOWN") return;

    const securityId = holdingIdentity({ ...item, securityId: null }, rowIndex);
    if (!stats[securityId]) {
      let displayName = item.name || baseTicker;
      if (baseTicker === "SPY") displayName = "SPDR S&P 500 ETF Trust";
      else if (baseTicker === "IVV") displayName = "iShares Core S&P 500 ETF";
      else if (baseTicker === "QQQ") displayName = "Invesco QQQ Trust";
      else if (baseTicker === "GOOGL") displayName = "Alphabet Inc. (Class A)";
      else if (baseTicker === "GOOG") displayName = "Alphabet Inc. (Class C)";
      else if (baseTicker === "META") displayName = "Meta Platforms Inc.";
      else if (baseTicker === "MSFT") displayName = "Microsoft Corp.";
      else if (baseTicker === "AMZN") displayName = "Amazon.com Inc.";
      else if (baseTicker === "AAPL") displayName = "Apple Inc.";
      else if (baseTicker === "NVDA") displayName = "NVIDIA Corp.";

      stats[securityId] = {
        ticker: baseTicker,
        securityId,
        name: displayName,
        sector: getMappedSector(baseTicker, item.sector),
        holders: new Set(),
        totalValue: 0
      };
    }

    const guruName = item.legalName;
    const val = Number(item.value) || 0;

    stats[securityId].holders.add(guruName);
    stats[securityId].totalValue += val;
  });

  const list = Object.values(stats);
  let sorted = [];

  if (CURRENT_CONSENSUS_TYPE === "HOLDERS") {
    // 🥇 최다 기관 합의 보유 순
    sorted = list
      .sort((a, b) => (b.holders.size - a.holders.size) || (b.totalValue - a.totalValue))
      .slice(0, 5);
  } else {
    // 🥈 최대 자금 집중(평가액) 순
    sorted = list
      .sort((a, b) => (b.totalValue - a.totalValue) || (b.holders.size - a.holders.size))
      .slice(0, 5);
  }

  if (sorted.length === 0) {
    grid.innerHTML = `<div style="grid-column: 1 / -1; padding: 24px; text-align: center; color: var(--text-subdued); font-size: 13px;">집계된 종목이 없습니다.</div>`;
    return;
  }

  grid.innerHTML = sorted.map((s, idx) => {
    const isHolders = CURRENT_CONSENSUS_TYPE === "HOLDERS";
    const holderCount = s.holders.size;
    const actionBadge = isHolders 
      ? `<span class="consensus-action-tag new">${holderCount}개사 보유</span>`
      : `<span class="consensus-action-tag add">부분집합 평가액</span>`;

    const realInfo = LIVE_PRICES[s.ticker];
    const currentQuote = quoteFields(s.ticker, realInfo);
    const priceText = priceLabel(currentQuote.curPrice);
    const chgVal = currentQuote.priceChangePct;
    const chgClass = chgVal > 0 ? "up" : (chgVal < 0 ? "down" : "");
    const chgText = Number.isFinite(chgVal) ? `${chgVal > 0 ? "+" : ""}${chgVal.toFixed(2)}%` : "";

    return `
      <div class="consensus-card" onclick="openConsensusStock(decodeURIComponent('${encodeURIComponent(s.securityId).replace(/'/g, '%27')}'))" title="클릭 시 ${escapeHtml(s.name)} 상세 분석 팝업을 엽니다">
        <div>
          <div class="consensus-rank-tag">TOP ${idx + 1}</div>
          <div class="consensus-card-header">
            <span class="consensus-ticker">${escapeHtml(s.ticker)}</span>
            ${actionBadge}
          </div>
          <div class="consensus-name" title="${escapeHtml(s.name)}">${escapeHtml(s.name)}</div>
        </div>
        <div>
          <div class="consensus-metric-row">
            <span class="consensus-metric-label">보유 기관수</span>
            <span class="consensus-metric-val" style="color: var(--spotify-green);">${holderCount}개 SEC 신고 법인</span>
          </div>
          <div class="consensus-metric-row">
            <span class="consensus-metric-label">합산 평가액</span>
            <span class="consensus-metric-val">${formatMoney(s.totalValue)}</span>
          </div>
          ${hasPrice(currentQuote.curPrice) ? `<div class="consensus-price-row">
            <span class="consensus-price">${escapeHtml(priceText)}</span>
            <span class="consensus-chg ${chgClass}">${chgText}</span>
          </div>
          <small class="consensus-quote-asof">${escapeHtml(currentQuote.quoteAsOf)}</small>` : ''}
        </div>
      </div>
    `;
  }).join("");
}

function openConsensusStock(securityId) {
  const grand = GURU_DATABASE["__GRAND_TOTAL__"];
  if (grand && grand.holdings) {
    const found = grand.holdings.find(h => h.securityId === securityId);
    if (found) {
      openStockModal(found);
      return;
    }
  }
  // Do not synthesize prices, sectors or buy signals for missing holdings.
  return;
}

/* ==============================================================================
   🔗 2번 기능: 13F 종목 상세 모달 내 '최근 내부자 거래 (Form 4)' 교차 분석 연동
   ============================================================================== */
async function renderModalInsiderCross(item) {
  const requestId = ++insiderRequestId;
  const container = document.getElementById("modalInsiderContent");
  if (!container) return;

  container.innerHTML = `<div style="padding: 16px; text-align: center; color: var(--text-subdued); font-size: 12px;">발행 종목 기준으로 Form 4 공시 확인 중...</div>`;

  const rows = await loadVerifiedForm4();
  if (requestId !== insiderRequestId) return;
  const issuer = form4IssuerForTicker(rows, item.baseTicker || item.ticker);
  const matched = issuer ? recentDirectPurchases().filter(row => row.issuerCik === issuer) : [];

  if (matched.length === 0) {
    container.innerHTML = `
      <div class="insider-empty-msg">
        <p>저장된 공시에서 이 발행사의 임원·이사 직접 매수를 확인하지 못했습니다.</p>
        <button type="button" class="btn-goto-f4" onclick="switchToForm4Issuer(${issuer ? `'${escapeHtml(issuer)}'` : 'null'}, 'ALL')">Form 4 전체 공시 보기</button>
      </div>
    `;
    return;
  }

  // 최근 5건 거래 목록 표
  const recentTrades = [...matched].sort((a, b) => String(b.filingDate || "").localeCompare(String(a.filingDate || ""))).slice(0, 5);
  const rowsHtml = recentTrades.map(trade => {
    const sharesDisplay = trade.shares ? Number(trade.shares).toLocaleString() + " 주" : "-";
    const priceDisplay = form4PriceWithBasis(trade);
    const totalValDisplay = trade.totalValue != null ? formatMoney(trade.totalValue) : "—";

    return `
      <tr>
        <td style="white-space: nowrap; color: #9ca3af;">${form4Dates(trade)}</td>
        <td class="form4-wrap">${form4Security(trade)}</td>
        <td style="font-weight: 700; color: #ffffff;">${escapeHtml(trade.insiderName || "-")}</td>
        <td style="color: var(--text-subdued);">${form4Relationship(trade)}</td>
        <td style="text-align: right;">${sharesDisplay}</td>
        <td style="text-align: right;">${priceDisplay}</td>
        <td style="text-align: right; font-weight: 700; color: #ffffff;">${totalValDisplay}</td>
      </tr>
    `;
  }).join("");

  container.innerHTML = `
    <div class="insider-cross-table-wrap">
      <table class="insider-cross-table">
        <thead>
          <tr>
            <th>거래일 / 공시일</th>
            <th>증권명</th>
            <th>신고자</th>
            <th>발행사와의 관계</th>
            <th style="text-align: right;">수량</th>
            <th style="text-align: right;">단가</th>
            <th style="text-align: right;">총 대금</th>
          </tr>
        </thead>
        <tbody>
          ${rowsHtml}
        </tbody>
      </table>
    </div>
    <div style="margin-top: 10px; display: flex; justify-content: space-between; align-items: center; flex-wrap: wrap; gap: 6px;">
      <span style="font-size: 11px; color: var(--text-subdued);">직접 매수 ${matched.length}건 중 최대 5건 표시</span>
      <button type="button" class="btn-goto-f4" onclick="switchToForm4Issuer('${escapeHtml(issuer)}')">이 발행사의 직접 매수 보기</button>
    </div>
  `;
}

function switchToForm4Issuer(issuer = null, scope = "DIRECT") {
  ++insiderRequestId;
  const modal = document.getElementById("stockModal");
  if (modal) modal.classList.remove("show");
  state.selectedF4Issuer = issuer;
  state.f4Filter = scope;
  state.isF4FavGroupActive = false;
  state.f4Query = "";
  const searchInput = document.getElementById("f4SearchInput");
  if (searchInput) searchInput.value = "";
  switchFilingMode("FORM4");
}

// Numeric views are restricted to the integrity-checked partial generation.
function verifiedDisplayRow(row) {
  return !!SEC_DISPLAY && SEC_DISPLAY_ROWS.has(row) &&
    (row.schemaVersion !== 3 || SECDisplayLoader.isReportedEquity(row, SEC_DISPLAY.classificationPolicy || [])) &&
    typeof row.legalName === 'string' && row.legalName.length > 0 && /^\d{10}$/.test(row.cik) &&
    Number.isSafeInteger(row.value) && row.value >= 0 && Number.isSafeInteger(row.shares) && row.shares >= 0 &&
    ['SH', 'PRN'].includes(row.shareType) && ['', 'PUT', 'CALL'].includes(row.putCall) &&
    typeof row.sourceRowId === 'string' && /^[a-f0-9]{64}$/.test(row.tableSha256) &&
    /^\d{4}-\d{2}-\d{2}$/.test(row.period) && /^\d{4}-\d{2}-\d{2}$/.test(row.filingDate) &&
    /^\d{10}-\d{2}-\d{6}$/.test(row.accession) && /^https:\/\/www\.sec\.gov\/Archives\/edgar\/data\//.test(row.sourceUrl);
}
function showUnavailableHoldings() {
  RAW_HOLDINGS = [];
  GURU_DATABASE = { __GRAND_TOTAL__: { name: '검증된 공시 수치 없음', fund: '부분집합 사용 불가',
    desc: '검증 실패 또는 확인된 행이 없습니다. 기존 미검증 자료를 대신 표시하지 않습니다.',
    aum: '확인된 수치 없음', rawAum: null, holdings: [], quarter: '확인 불가' } };
  if (document.getElementById("view13F")?.style?.display !== "none") {
    for (const [id, text] of Object.entries({currentGuruName:'검증된 공시 수치 없음',currentFundName:'부분집합 사용 불가',currentQuarter:'보유 기준일 확인 불가',currentGuruDesc:'검증된 자료가 없어 수치를 표시하지 않습니다.'})) {
      const el = document.getElementById(id);
      if (el) el.textContent = text;
    }
  }
  for (const id of ['metricTotalAum', 'metricTotalHoldings', 'metricTopBuy', 'metricTopHolding']) {
    const el = document.getElementById(id); if (el) el.textContent = '확인 불가';
  }
  for (const id of ['consensusCardsGrid', 'tableBody', 'treemapContainer', 'sectorStackedBar', 'sectorLegend', 'partialSourceList']) {
    const el = document.getElementById(id); if (el) el.textContent = '';
  }
  ACTIVE_STOCK_ITEM = null;
  const modal = document.getElementById('stockModal'); if (modal?.classList) modal.classList.remove('show');
  renderGuruSidebar();
}
function form13FQuarterProgress(coverage, now = new Date()) {
  const period = new Date(Date.UTC(now.getUTCFullYear(), Math.floor(now.getUTCMonth() / 3) * 3, 0));
  const periodDate = period.toISOString().slice(0, 10);
  const verified = new Map(coverage.labels.filter(item => item.status === 'available')
    .map(item => [item.cik, item]));
  const sorted = [...verified.values()].sort((a, b) => a.legalName.localeCompare(b.legalName));
  const institutions = sorted.filter(item => item.reportDate === periodDate);
  const missing = sorted.filter(item => item.reportDate !== periodDate);
  const quarter = Math.ceil((period.getUTCMonth() + 1) / 3);
  const label = `${period.getUTCFullYear()}년 ${quarter}분기 공시 ${institutions.length}/${verified.size}곳 반영`;
  return { label, institutions, missing, quarter, periodDate };
}

function renderForm13FQuarterMissing(institutions, period, display) {
  const section = document.getElementById('form13FQuarterMissing');
  const list = document.getElementById('form13FQuarterMissingList');
  section.hidden = institutions.length === 0;
  list.replaceChildren();
  const reasons = {
    reporting_notice: '다른 기관이 대신 보고한다는 통지서(13F-NT) 제출 · 보유 내역 검증 보류',
    share_class_review: '공시의 증권 유형 확인 필요',
    verification_pending: '접수된 공시의 보유 내역 검증 보류'
  };
  const quarterLabel = date => `${date.slice(0, 4)}년 ${Math.ceil(Number(date.slice(5, 7)) / 3)}분기`;
  for (const institution of institutions) {
    const { cik, legalName, reportDate } = institution;
    const holdback = display.manifest?.filingHoldbacks?.[cik];
    const hasFiling = holdback?.period === period && /^\d{10}-\d{2}-\d{6}$/.test(holdback.accession);
    const row = document.createElement('li');
    const name = document.createElement('strong');
    name.textContent = legalName;
    const reason = document.createElement('span');
    reason.textContent = (hasFiling && reasons[holdback.reason]) || '이 분기 보유 내역이 아직 확인되지 않았습니다.';
    const previous = document.createElement('span');
    previous.textContent = `최근 공시 전체에 ${quarterLabel(reportDate)} 자료 표시 · 보유 기준일 `;
    const date = document.createElement('time');
    date.dateTime = reportDate;
    date.textContent = reportDate;
    previous.appendChild(date);
    const links = document.createElement('div');
    links.className = 'form13f-quarter-missing-links';
    const addLink = (label, url) => {
      const href = safeSecUrl(url);
      if (href === '#') return;
      const link = document.createElement('a');
      link.textContent = label;
      link.href = href;
      link.target = '_blank';
      link.rel = 'noopener noreferrer';
      links.appendChild(link);
    };
    if (hasFiling) {
      const { accession, reason } = holdback;
      const type = reason === 'reporting_notice' ? '통지서' : '공시';
      addLink(`${quarterLabel(period)} SEC ${type}`,
        `https://www.sec.gov/Archives/edgar/data/${Number(cik)}/${accession.replaceAll('-', '')}/${accession}-index.html`);
    }
    const sources = display.sources.filter(source => source.cik === cik && source.period === reportDate);
    for (const source of sources) {
      const label = `${quarterLabel(reportDate)} SEC 원문`;
      addLink(sources.length > 1 ? `${label} · ${source.filingDate}` : label, source.sourceUrl);
    }
    row.append(name, reason, previous, links);
    list.appendChild(row);
  }
}

async function selectForm13FReportPeriod(period) {
  const selector = document.getElementById('form13FQuarterFilter');
  const status = document.getElementById('form13FQuarterStatus');
  if (selector.disabled) return false;
  if (state.reportPeriod13F === period) return true;
  const archive = form13FQuarterCatalog?.[period];
  selector.disabled = true;
  selector.value = state.reportPeriod13F;
  status.textContent = archive ? '분기 공시를 불러오는 중입니다.' : '';
  try {
    const display = archive ? await loadSecDisplayInWorker({ reportPeriod: period }) : null;
    if (display) display.rows.forEach(row => SEC_DISPLAY_ROWS.add(row));
    archived13FDisplay = display;
    state.reportPeriod13F = period;
    selector.value = period;
    processAndRenderHoldingsData(true);
    renderForm13FVerification();
    status.textContent = form13FQuarterCatalog ? '' : '보관 목록을 불러오지 못해 최근 자료만 표시합니다.';
    return true;
  } catch (error) {
    console.warn('분기 공시 검증 실패:', error);
    selector.value = state.reportPeriod13F;
    status.textContent = '선택한 분기 공시를 불러오지 못했습니다. 다시 시도해 주세요.';
    return false;
  } finally {
    selector.disabled = false;
  }
}

function renderPartialCoverage() {
  const quarterPanel = document.getElementById('form13FQuarterPanel');
  const quarterList = document.getElementById('form13FQuarterInstitutions');
  const quarterFilter = document.getElementById('form13FQuarterFilter');
  if (quarterPanel) quarterPanel.hidden = !SEC_DISPLAY;
  if (quarterFilter) quarterFilter.parentElement.hidden = !SEC_DISPLAY;
  if (quarterList) quarterList.replaceChildren();
  renderForm13FVerification();
  if (!SEC_DISPLAY) return;
  if (quarterPanel) {
    const { label, institutions, missing, periodDate } = form13FQuarterProgress(SEC_DISPLAY.coverage);
    document.getElementById('form13FQuarterProgress').textContent = label;
    document.getElementById('form13FQuarterEmpty').hidden = institutions.length > 0;
    renderForm13FQuarterMissing(missing, periodDate, SEC_DISPLAY);
    if (quarterFilter) {
      const periods = new Set(Object.keys(form13FQuarterCatalog || {}));
      SEC_DISPLAY.coverage.labels.forEach(item => {
        if (item.status === 'available' && item.holdingsCount > 0) periods.add(item.reportDate);
      });
      quarterFilter.replaceChildren(new Option('최근 공시 전체', ''),
        ...[...periods].sort().reverse().map(period => {
          const quarter = Math.ceil(Number(period.slice(5, 7)) / 3);
          return new Option(`${period.slice(0, 4)}년 ${quarter}분기`, period);
        }));
      quarterFilter.value = state.reportPeriod13F;
      quarterFilter.onchange = () => selectForm13FReportPeriod(quarterFilter.value);
      if (!form13FQuarterCatalog) {
        document.getElementById('form13FQuarterStatus').textContent = '보관 목록을 불러오지 못해 최근 자료만 표시합니다.';
      }
    }
    for (const institution of institutions) {
      const row = document.createElement('li');
      const name = document.createElement(institution.holdingsCount > 0 ? 'button' : 'span');
      const date = document.createElement('time');
      name.textContent = institution.legalName;
      if (name.tagName === 'BUTTON') {
        name.type = 'button';
        name.onclick = async () => {
          if (state.reportPeriod13F && state.reportPeriod13F !== institution.reportDate &&
              !(await selectForm13FReportPeriod(institution.reportDate))) return;
          if (state.currentFilingType !== '13F') return;
          const key = institution.legalName;
          if (GURU_DATABASE[key]?.cik !== institution.cik) return;
          selectGuru(key);
          const section = document.getElementById('form13FHoldingsSection');
          section.focus({ preventScroll: true });
          section.scrollIntoView({ block: 'start' });
        };
      }
      date.dateTime = institution.reportDate;
      date.textContent = institution.reportDate;
      row.append(name, date);
      quarterList.appendChild(row);
    }
  }
}

function renderForm13FVerification() {
  const status = document.getElementById('partialDisplayStatus');
  const list = document.getElementById('partialCoverageList');
  if (list) list.replaceChildren();
  const display = archived13FDisplay || SEC_DISPLAY;
  if (!display) {
    if (status) status.textContent = '공시 부분집합 사용 불가. 검증되지 않은 기존 자료는 표시하지 않습니다.';
    return;
  }
  const period = state.reportPeriod13F;
  const labels = period ? display.coverage.labels.filter(item => item.reportDate === period) : display.coverage.labels;
  const verified = labels.filter(item => item.status === 'available');
  const entities = new Set(verified.map(item => item.cik));
  const compared = [...entities].filter(cik => display.comparisons?.has(cik)).length;
  const scope = period
    ? `보유 기준일 ${period} · ${verified.length}개 추적명 확인 · ${entities.size}개 SEC 신고 법인`
    : `${verified.length}/${labels.length} 추적명 확인 · ${entities.size}개 SEC 신고 법인 · ${labels.length - verified.length}개 검증 중`;
  const { freshness } = display;
  const verificationScope = period && !archived13FDisplay ? '최근 공시 전체 기준 · ' : '';
  if (status) status.textContent = `${scope}. ${verificationScope}${freshness.label} · 불러온 UTC ${freshness.loadedAt || "미확인"} · 최초 원천 확인 UTC ${freshness.acquisitionStartedAt || display.manifest?.acquisitionStartedAt || "미확인"} · 마지막 확인 UTC ${freshness.lastCheckedAt}. 전체 커버리지 및 현재 실시간 포트폴리오가 아닙니다. 숫자 합계는 검증된 비파생 주식 부분집합입니다. 직전 분기 비교 자료가 확인된 법인 ${compared}곳.`;
  for (const source of display.manifest?.sources || []) {
    if (status && source.summaryDifferenceUsd) {
      status.textContent += ` ${source.legalName}의 신고 요약액과 종목 합계 간 차이는 $${source.summaryDifferenceUsd}입니다. 종목별 신고 금액을 합산했습니다.`;
    }
  }
  for (const item of labels) {
    const li = document.createElement('li');
    li.textContent = `${item.label} (원래 추적명) · ${item.status === 'available' ? `확인됨 · SEC 신고 법인 ${item.legalName} · CIK ${item.cik}` : `검증 중 · ${item.reason || '원천 무결성 확인 대기'} · 보유 수치 없음`}`;
    if (list) list.appendChild(li);
  }
}
function renderSelectedSources(guru) {
  const container = document.getElementById('partialSourceList');
  if (!container) return;
  container.replaceChildren();
  if (!SEC_DISPLAY) return;
  const sources = guru.sources || SEC_DISPLAY.sources;
  for (const source of sources || []) {
    const line = document.createElement('p');
    line.textContent = `${source.legalName || ''} · 보유 기준일 ${source.period} · 공시/수정 공시일 ${source.filingDate} · `;
    const link = document.createElement('a');
    link.textContent = source.accession;
    link.href = safeSecUrl(source.sourceUrl);
    link.target = '_blank'; link.rel = 'noopener noreferrer';
    line.appendChild(link); container.appendChild(line);
  }
}
function buildPartialCsv(guru) {
  if (!SEC_DISPLAY) throw new Error('Verified partial display unavailable');
  const display = archived13FDisplay || SEC_DISPLAY;
  const rows = [
    ['범위', state.reportPeriod13F ? `확인된 공시 부분집합 · 보유 기준일 ${state.reportPeriod13F}` :
      '확인된 공시 부분집합: 43/50 추적명, 42 SEC 신고 법인, 7 검증 중'],
    ['안내', '분기말 평가단가 = 동일 기준일 공시 평가액 ÷ 보유 주식 수'],
    ['불러온 UTC', display.freshness.loadedAt || '미확인'],
    ['최초 원천 확인 UTC', display.freshness.acquisitionStartedAt || display.manifest?.acquisitionStartedAt || '미확인'],
    ['마지막 확인 UTC', display.freshness.lastCheckedAt, display.freshness.label],
    ['법인/부분집합', guru.name],
    ['종목', '티커', 'CUSIP', '주식 유형', '옵션', '보유 신고 법인 수', '공시 보유 변화', '주식수', '평가금액 USD', '부분집합 비중 %', '보유 기준일 시작', '보유 기준일 끝', '분기말 평가단가 USD']
  ];
  for (const h of guru.holdings || []) {
    if (!Number.isSafeInteger(h.value) || !Number.isSafeInteger(h.rawShares) || !h.shareType || !h.cusip) continue;
    rows.push([h.name, h.ticker, h.cusip, h.shareType, h.putCall || '', h.holders || 1, holdingChangeText(h), h.rawShares, h.value, h.weight,
      h.periodRange?.[0] || '', h.periodRange?.[1] || '', h.filingUnitValue ?? '']);
  }
  rows.push(['출처', '법인', '보유 기준일', '공시/수정 공시일', 'SEC accession', 'SEC 원문']);
  for (const source of guru.sources || display.sources || []) rows.push(['SEC', source.legalName || guru.name, source.period, source.filingDate, source.accession, source.sourceUrl]);
  return '\uFEFF' + rows.map(row => row.map(cell => {
    const text = String(cell ?? '');
    return '"' + (/^[=+@\-]/.test(text) ? "'" : '') + text.replace(/"/g, '""') + '"';
  }).join(',')).join('\n');
}
