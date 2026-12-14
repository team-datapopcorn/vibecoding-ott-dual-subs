/**
 * Background Service Worker
 * - 쿠팡플레이: *.coupangstreaming.com 에서 .vtt 자막 감지
 * - 넷플릭스: *.nflxvideo.net 에서 TTML 자막 감지
 * - 감지된 자막 URL을 Content Script에 전달하여 이중자막 표시
 */

// --- 플랫폼별 자막 감지 규칙 ---
const PLATFORM_RULES = {
  coupangplay: {
    // 쿠팡플레이: /subtitle/ 경로의 .vtt 파일
    test: (url) => url.includes('/subtitle/') && url.includes('.vtt'),
    format: 'vtt',
  },
  netflix: {
    // 넷플릭스: nflxvideo.net에서 오는 TTML 자막
    // 넷플릭스는 URL에 timedtext 힌트가 없을 수 있으므로
    // Content-Type (application/ttml+xml) 또는 응답 크기로 판별
    test: (url) => url.includes('nflxvideo.net'),
    format: 'ttml',
  },
};

const subtitleQueues = new Map();
function withSubtitleQueue(tabId, task) {
  const prior=subtitleQueues.get(tabId)||Promise.resolve();
  const next=prior.catch(()=>{}).then(task);subtitleQueues.set(tabId,next);
  next.finally(()=>{if(subtitleQueues.get(tabId)===next)subtitleQueues.delete(tabId);}).catch(()=>{});
  return next;
}
// --- Storage helpers ---
async function getSubtitles(tabId) {
  const key = `subs_${tabId}`;
  const result = await chrome.storage.session.get(key);
  return result[key] || [];
}

async function setSubtitles(tabId, subs) {
  const key = `subs_${tabId}`;
  await chrome.storage.session.set({ [key]: subs });
}

async function clearSubtitles(tabId) {
  const key = `subs_${tabId}`;
  await chrome.storage.session.remove(key);
}

async function clearPlatform(tabId) {
  const key = `platform_${tabId}`;
  await chrome.storage.session.remove(key);
}

async function getPlatform(tabId) {
  const key = `platform_${tabId}`;
  const result = await chrome.storage.session.get(key);
  return result[key] || 'unknown';
}

async function setPlatform(tabId, platform) {
  const key = `platform_${tabId}`;
  await chrome.storage.session.set({ [key]: platform });
}

// --- 네트워크 요청 감시: 쿠팡플레이 ---
chrome.webRequest.onCompleted.addListener(
  async (details) => {
    if (details.tabId < 0) return;
    const url = details.url;

    if (!PLATFORM_RULES.coupangplay.test(url)) return;

    await handleSubtitleDetected(details.tabId, url, 'coupangplay', 'vtt');
  },
  { urls: ['*://*.coupangstreaming.com/*'] }
);

// --- 네트워크 요청 감시: 넷플릭스 ---
// 넷플릭스는 nflxvideo.net에서 자막과 비디오 청크가 모두 옴
// Content-Type 헤더로 자막(ttml+xml, text/xml) vs 비디오(video/mp4) 구분
chrome.webRequest.onCompleted.addListener(
  async (details) => {
    if (details.tabId < 0) return;

    const url = details.url;
    const contentType = getHeader(details.responseHeaders, 'content-type') || '';

    // TTML/XML 자막만 필터링
    const isSubtitle =
      contentType.includes('ttml') ||
      contentType.includes('xml') ||
      contentType.includes('text/plain');

    // 비디오/오디오 제외
    const isMedia =
      contentType.includes('video') ||
      contentType.includes('audio') ||
      contentType.includes('octet-stream');

    if (isMedia || !isSubtitle) return;

    await handleSubtitleDetected(details.tabId, url, 'netflix', 'ttml');
  },
  { urls: ['*://*.nflxvideo.net/*'] },
  ['responseHeaders']
);

// 응답 헤더에서 특정 헤더 값 추출
function getHeader(headers, name) {
  if (!headers) return null;
  const h = headers.find((h) => h.name.toLowerCase() === name.toLowerCase());
  return h ? h.value : null;
}

// --- 공통: 자막 감지 처리 ---
function handleSubtitleDetected(tabId, url, platform, format) {
  return withSubtitleQueue(tabId, async () => {
  const subs = await getSubtitles(tabId);

  // 중복 방지
  if (subs.some((s) => s.url === url)) return;

  subs.push({
    url,
    format,
    platform,
    detectedAt: Date.now(),
    filename: extractFilename(url),
  });

  await setSubtitles(tabId, subs);
  await setPlatform(tabId, platform);
  updateBadge(tabId, subs.length);

  console.log(`[${platform}] 자막 감지 (${format}): ${url.substring(0, 80)}... (총 ${subs.length}개)`);

  // 한 개도 전달해 준비 상태(1/2)를 표시하고, 두 개가 모이면 활성화합니다.
  if (subs.length > 0) {
    sendSubtitleUrlsToContentScript(tabId, subs);
  }
  });
}

// Content Script에 자막 URL 전달
async function sendSubtitleUrlsToContentScript(tabId, subs) {
  const payload = {
    type: 'SUBTITLE_URLS',
    urls: subs.map((s) => s.url),
    formats: subs.map((s) => s.format),
    platform: subs[0]?.platform || 'unknown',
  };

  try {
    await chrome.tabs.sendMessage(tabId, payload);
    console.log(`[이중자막] Tab ${tabId}에 자막 ${subs.length}개 전달 (${payload.platform})`);
  } catch {
    setTimeout(() => {
      chrome.tabs.sendMessage(tabId, payload).catch(() => {});
    }, 2000);
  }
}

function resetSubtitleSession(tabId) {
  return withSubtitleQueue(tabId,async()=>{
    await Promise.all([clearSubtitles(tabId),clearPlatform(tabId)]);
    await updateBadge(tabId,0);
  });
}

// URL에서 파일명 추출
function extractFilename(url) {
  try {
    const pathname = new URL(url).pathname;
    return pathname.split('/').pop();
  } catch {
    return 'subtitle';
  }
}

// 배지 업데이트
async function updateBadge(tabId, count) {
  // onRemoved fires after the tab is gone; badge writes must not reject the worker.
  try {
    await chrome.action.setBadgeText({ text: count > 0 ? String(count) : '', tabId });
    if (count > 0) await chrome.action.setBadgeBackgroundColor({ color: '#E53935', tabId });
  } catch { /* A closed tab has no badge to update. */ }
}

// 탭 정리
chrome.tabs.onRemoved.addListener((tabId) => {
  resetSubtitleSession(tabId);
});

chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
  if (changeInfo.status === 'loading') {
    resetSubtitleSession(tabId);
  }
});

// 메시지 처리
chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message.type === 'GET_SUBTITLES') {
    getSubtitles(message.tabId).then(async (subs) => {
      const platform = await getPlatform(message.tabId);
      sendResponse({ subtitles: subs, platform });
    });
    return true;
  }

  if (message.type === 'GET_MY_SUBTITLES') {
    const tabId = sender.tab?.id;
    if (!tabId) { sendResponse([]); return true; }

    getSubtitles(tabId).then(async (subs) => {
      const platform = await getPlatform(tabId);
      const payload = subs.map((s) => ({ url: s.url, format: s.format }));
      if (subs.length >= 2) {
        chrome.tabs.sendMessage(tabId, {
          type: 'SUBTITLE_URLS',
          urls: subs.map((s) => s.url),
          formats: subs.map((s) => s.format),
          platform,
        }).catch(() => {});
      }
      sendResponse({ subtitles: payload, platform });
    });
    return true;
  }

  if (message.type === 'RESET_SUBTITLE_SESSION') {
    const tabId = sender.tab?.id;
    if (!tabId) {
      sendResponse({ ok: false });
      return true;
    }

    resetSubtitleSession(tabId).then(() => {
      console.log(`[이중자막] Tab ${tabId} 자막 세션 초기화 (${message.reason || 'unknown'})`);
      sendResponse({ ok: true });
    });
    return true;
  }
});

importScripts('credential-reload.js', 'phrase-dictionary.js', 'study-ai.js', 'translate-beta.js', 'dub-beta.js', 'ja-vocab.js');

// 다른 언어 자막 무료 베타: 콘텐츠 스크립트의 번역 요청을 서버로 중계하고 결과를 로컬 캐시한다.
chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message?.type !== 'BETA_TRANSLATE') return false;
  if (!sender.tab) { sendResponse({ ok: false, code: 'FORBIDDEN' }); return false; }
  globalThis.OTTDualSubsTranslateBeta.handleTranslate(message, {
    storage: chrome.storage.local,
    fetchImpl: (...args) => fetch(...args),
    version: chrome.runtime.getManifest().version,
  }).then(sendResponse, () => sendResponse({ ok: false, code: 'INTERNAL_ERROR' }));
  return true;
});

// AI 더빙 (실험): 자막 한 줄을 서버에서 음성으로 받아 콘텐츠 스크립트에 base64로 넘긴다.
chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message?.type !== 'DUB_LINE') return false;
  if (!sender.tab) { sendResponse({ ok: false, code: 'FORBIDDEN' }); return false; }
  globalThis.OTTDualSubsDubBeta.handleDub(message, {
    fetchImpl: (...args) => fetch(...args),
    getInstallId: () => globalThis.OTTDualSubsTranslateBeta.installId(chrome.storage.local),
    version: chrome.runtime.getManifest().version,
  }).then(sendResponse, () => sendResponse({ ok: false, code: 'INTERNAL_ERROR' }));
  return true;
});

// 오늘 무료 사용량: 팝업이 열릴 때 서버에서 남은 비율을 받아 온다(설치 ID만 보낸다).
chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message?.type !== 'GET_QUOTA') return false;
  if (sender.id !== chrome.runtime.id) { sendResponse({ ok: false, code: 'FORBIDDEN' }); return false; }
  (async () => {
    const iid = await globalThis.OTTDualSubsTranslateBeta.installId(chrome.storage.local);
    const response = await fetch('https://ott-api.datapopcorn.ai/v1/quota?iid=' + encodeURIComponent(iid));
    return response.ok ? response.json() : { ok: false, code: 'HTTP_' + response.status };
  })().then(sendResponse, () => sendResponse({ ok: false, code: 'NETWORK' }));
  return true;
});

// 일본어 단어 카드(JLPT): 일본어 대사 몇 줄을 서버로 보내 주요 단어를 받는다.
chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message?.type !== 'JA_VOCAB') return false;
  if (!sender.tab) { sendResponse({ ok: false, code: 'FORBIDDEN' }); return false; }
  globalThis.OTTDualSubsJaVocab.handleVocab(message, {
    fetchImpl: (...args) => fetch(...args),
    getInstallId: () => globalThis.OTTDualSubsTranslateBeta.installId(chrome.storage.local),
    version: chrome.runtime.getManifest().version,
  }).then(sendResponse, () => sendResponse({ ok: false, code: 'INTERNAL_ERROR' }));
  return true;
});

// ---- 모든 사이트 영상 이중자막 (실험, 2026-12-07) ----
// 팝업에서 켜면(모든 사이트 접근 권한을 받은 뒤) 쿠팡·넷플릭스 밖의 페이지에도 범용 자막 스크립트를 넣는다.
const GENERIC_ID = 'ottds-generic';
const GENERIC_FILES = ['vtt-parser.js', 'translate-beta.js', 'float-ui.js', 'generic-video.js'];
async function genericRegistered() {
  try { return (await chrome.scripting.getRegisteredContentScripts({ ids: [GENERIC_ID] })).length > 0; } catch { return false; }
}
async function setGeneric(on, tabId) {
  if (on) {
    const granted = await chrome.permissions.contains({ origins: ['<all_urls>'] });
    if (!granted) return { ok: false, code: 'PERMISSION_REQUIRED' };
    if (await genericRegistered()) await chrome.scripting.unregisterContentScripts({ ids: [GENERIC_ID] });
    {
      await chrome.scripting.registerContentScripts([{ id: GENERIC_ID, matches: ['<all_urls>'], excludeMatches: ['*://*.netflix.com/*', '*://*.coupangplay.com/*', '*://*.tving.com/*', '*://*.wavve.com/*'], js: GENERIC_FILES, allFrames: true, runAt: 'document_idle', persistAcrossSessions: true }]);
    }
    if (Number.isInteger(tabId)) { try { await chrome.scripting.executeScript({ target: { tabId, allFrames: true }, files: GENERIC_FILES }); } catch {} }
  } else if (await genericRegistered()) {
    await chrome.scripting.unregisterContentScripts({ ids: [GENERIC_ID] });
  }
  await chrome.storage.local.set({ genericVideo: on });
  return { ok: true, on };
}
chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message?.type !== 'GENERIC_SET' && message?.type !== 'GENERIC_STATUS') return false;
  if (sender.id !== chrome.runtime.id || sender.tab) { sendResponse({ ok: false, code: 'FORBIDDEN' }); return false; }
  (async () => {
    if (message.type === 'GENERIC_STATUS') {
      const { genericVideo } = await chrome.storage.local.get('genericVideo');
      return { ok: true, on: Boolean(genericVideo) && await chrome.permissions.contains({ origins: ['<all_urls>'] }), registered: await genericRegistered() };
    }
    return setGeneric(Boolean(message.on), message.tabId);
  })().then(sendResponse, () => sendResponse({ ok: false, code: 'INTERNAL_ERROR' }));
  return true;
});
// 텍스트 트랙이 없는 플레이어(Video.js 등)의 .vtt 자막 파일을 대신 받아 준다. 페이지가 이미 받은 .vtt 주소만, 크기 제한.
chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message?.type !== 'GENERIC_FETCH_VTT') return false;
  let url;
  try { url = new URL(String(message.url || '')); } catch { sendResponse({ ok: false, code: 'BAD_URL' }); return false; }
  if (!sender.tab || !/^https?:$/.test(url.protocol) || !/\.vtt$/i.test(url.pathname)) { sendResponse({ ok: false, code: 'FORBIDDEN' }); return false; }
  (async () => {
    const r = await fetch(url.href, { credentials: 'include' });
    if (!r.ok) return { ok: false, code: 'HTTP_' + r.status };
    const text = await r.text();
    if (text.length > 2_000_000 || !/^\uFEFF?WEBVTT/.test(text)) return { ok: false, code: 'NOT_VTT' };
    return { ok: true, text };
  })().then(sendResponse, () => sendResponse({ ok: false, code: 'FETCH_FAILED' }));
  return true;
});
// 업데이트·재시작 뒤에도 켜 둔 상태를 유지한다. 권한을 빼면 끈다.
async function restoreGeneric() {
  const { genericVideo } = await chrome.storage.local.get('genericVideo');
  if (genericVideo) await setGeneric(true).catch(() => {});
}
chrome.runtime.onInstalled.addListener(() => { restoreGeneric(); });
chrome.runtime.onStartup?.addListener(() => { restoreGeneric(); });
chrome.permissions.onRemoved.addListener((p) => { if ((p.origins || []).includes('<all_urls>')) setGeneric(false).catch(() => {}); });
