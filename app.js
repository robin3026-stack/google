'use strict';

/**
 * =========================================================================
 * 클라우드 저장소 연동 (Firebase 환경 자동 감지 및 동적 로드)
 * =========================================================================
 */
(function () {
  let db = null, auth = null, userId = null, cloudReady = false;
  let fsDoc = null, fsSetDoc = null, fsDeleteDoc = null;
  const appId = typeof __app_id !== 'undefined' ? __app_id : 'one-song-free-app';

  async function initCloudStorage() {
    try {
      if (typeof __firebase_config === 'undefined' || !__firebase_config) return;
      const [
        { initializeApp },
        { getAuth, signInAnonymously, signInWithCustomToken },
        { getFirestore, doc, setDoc, getDoc, deleteDoc, onSnapshot, collection }
      ] = await Promise.all([
        import('https://www.gstatic.com/firebasejs/11.6.1/firebase-app.js'),
        import('https://www.gstatic.com/firebasejs/11.6.1/firebase-auth.js'),
        import('https://www.gstatic.com/firebasejs/11.6.1/firebase-firestore.js')
      ]);

      fsDoc = doc;
      fsSetDoc = setDoc;
      fsDeleteDoc = deleteDoc;

      const firebaseConfig = JSON.parse(__firebase_config);
      const app = initializeApp(firebaseConfig);
      db = getFirestore(app);
      auth = getAuth(app);

      if (typeof __initial_auth_token !== 'undefined' && __initial_auth_token) {
        await signInWithCustomToken(auth, __initial_auth_token);
      } else {
        await signInAnonymously(auth);
      }
      userId = auth.currentUser?.uid || crypto.randomUUID();
      cloudReady = true;

      // 클라우드에서 마지막 자동 저장 상태 불러오기
      const activeRef = doc(db, 'artifacts', appId, 'users', userId, 'oneSongState', 'activeWork');
      const snap = await getDoc(activeRef);
      if (snap.exists() && snap.data()?.payload) {
        const restored = JSON.parse(snap.data().payload);
        if (restored && restored.confirmed && Array.isArray(restored.history)) {
          window.__applyRestoredState?.(restored);
        }
      }

      // 저장된 프로젝트 목록 실시간 동기화
      const listCol = collection(db, 'artifacts', appId, 'users', userId, 'oneSongProjects');
      onSnapshot(listCol, (snapshot) => {
        const items = [];
        snapshot.forEach(d => items.push({ id: d.id, ...d.data() }));
        items.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
        window.__cloudProjects = items;
      }, (err) => {
        console.warn('작업 목록 동기화 대기:', err);
      });
    } catch (e) {
      console.warn('클라우드 저장소 초기화 건너뜀:', e);
    }
  }

  window.__syncActiveWorkToCloud = async function (stateObj) {
    if (!cloudReady || !db || !userId || !fsDoc || !fsSetDoc) return;
    try {
      const activeRef = fsDoc(db, 'artifacts', appId, 'users', userId, 'oneSongState', 'activeWork');
      await fsSetDoc(activeRef, {
        payload: JSON.stringify(stateObj),
        updatedAt: Date.now()
      });
    } catch (e) {
      console.warn('자동 저장 동기화 지연:', e);
    }
  };

  window.__saveNamedProjectToCloud = async function (projectId, title, stateObj) {
    if (!cloudReady || !db || !userId || !fsDoc || !fsSetDoc) return false;
    try {
      const projRef = fsDoc(db, 'artifacts', appId, 'users', userId, 'oneSongProjects', projectId);
      await fsSetDoc(projRef, {
        title: title || '이름 없는 곡',
        story: (stateObj.story || '').slice(0, 60),
        stage: stateObj.stage || 0,
        payload: JSON.stringify(stateObj),
        updatedAt: Date.now()
      });
      return true;
    } catch (e) {
      console.warn('프로젝트 저장 실패:', e);
      return false;
    }
  };

  window.__deleteNamedProjectFromCloud = async function (projectId) {
    if (!cloudReady || !db || !userId || !fsDoc || !fsDeleteDoc) return;
    try {
      const projRef = fsDoc(db, 'artifacts', appId, 'users', userId, 'oneSongProjects', projectId);
      await fsDeleteDoc(projRef);
    } catch (e) {
      console.warn('프로젝트 삭제 실패:', e);
    }
  };

  initCloudStorage();
})();

/**
 * =========================================================================
 * 구글 드라이브(appDataFolder) 자동 저장 및 동기화 엔진
 * - GitHub Pages 등 HTTPS / localhost 환경에서 Google OAuth 2.0으로 동작
 * - 앱 전용 숨김 폴더(appDataFolder)에 active 작업 및 보관함 목록 자동 동기화
 * =========================================================================
 */
const DEFAULT_GDRIVE_CLIENT_ID = '707912125465-mrj9ea50elii0720t4tk1cnlhbbfbd4s.apps.googleusercontent.com';
const GDRIVE_SCOPE = 'https://www.googleapis.com/auth/drive.appdata';
const GDRIVE_ACTIVE_FILE = 'one-song-active.json';
const GDRIVE_PROJECTS_FILE = 'one-song-projects.json';

const driveState = {
  token: '',
  expiresAt: 0,
  connected: false,
  syncing: false,
  lastSyncedAt: 0,
  lastError: ''
};
let driveTokenClient = null;
let driveClientIdInited = '';

function getDriveConfig() {
  try {
    const saved = JSON.parse(localStorage.getItem('one-song-gdrive-config-v1') || '{}');
    return { clientId: (saved.clientId || DEFAULT_GDRIVE_CLIENT_ID || '').trim() };
  } catch (e) {
    return { clientId: DEFAULT_GDRIVE_CLIENT_ID };
  }
}

function saveDriveConfig(cfg) {
  try {
    localStorage.setItem('one-song-gdrive-config-v1', JSON.stringify(cfg));
  } catch (e) {}
}

function updateDriveBadge() {
  const btn = $('driveBtn');
  if (!btn) return;
  btn.classList.remove('drive-on', 'drive-warn');
  if (driveState.syncing) {
    btn.textContent = '동기화중…';
    btn.classList.add('drive-on');
  } else if (driveState.connected) {
    btn.textContent = '드라이브 ✓';
    btn.classList.add('drive-on');
  } else if (driveState.lastError) {
    btn.textContent = '드라이브 !';
    btn.classList.add('drive-warn');
  } else {
    btn.textContent = '드라이브';
  }
}

async function driveFetch(url, options = {}) {
  if (!driveState.token || Date.now() >= driveState.expiresAt - 10000) {
    driveState.connected = false;
    driveState.lastError = '로그인이 만료되었습니다. 다시 연결해 주세요.';
    updateDriveBadge();
    throw new Error('Google Drive token expired');
  }
  const headers = new Headers(options.headers || {});
  headers.set('Authorization', `Bearer ${driveState.token}`);
  const res = await fetch(url, { ...options, headers });
  if (res.status === 401) {
    driveState.connected = false;
    driveState.token = '';
    driveState.lastError = '인증이 만료되었습니다. 다시 연결해 주세요.';
    updateDriveBadge();
    throw new Error('Google Drive 401 Unauthorized');
  }
  if (!res.ok) {
    throw new Error(`Drive HTTP ${res.status}`);
  }
  return res;
}

async function findDriveAppFile(fileName) {
  const q = encodeURIComponent(`name='${fileName}' and trashed=false`);
  const res = await driveFetch(`https://www.googleapis.com/drive/v3/files?spaces=appDataFolder&q=${q}&fields=files(id,name,modifiedTime)`);
  const data = await res.json();
  return data?.files?.[0] || null;
}

async function readDriveJson(fileName) {
  const file = await findDriveAppFile(fileName);
  if (!file) return null;
  const res = await driveFetch(`https://www.googleapis.com/drive/v3/files/${encodeURIComponent(file.id)}?alt=media`);
  return await res.json();
}

async function writeDriveJson(fileName, payloadObj) {
  const existing = await findDriveAppFile(fileName);
  const jsonStr = JSON.stringify(payloadObj);

  if (existing) {
    await driveFetch(`https://www.googleapis.com/upload/drive/v3/files/${encodeURIComponent(existing.id)}?uploadType=media`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: jsonStr
    });
    return;
  }

  const boundary = '-------oneSongDriveBoundary' + Date.now();
  const metadata = JSON.stringify({ name: fileName, parents: ['appDataFolder'] });
  const body =
    `--${boundary}\r\n` +
    `Content-Type: application/json; charset=UTF-8\r\n\r\n` +
    `${metadata}\r\n` +
    `--${boundary}\r\n` +
    `Content-Type: application/json; charset=UTF-8\r\n\r\n` +
    `${jsonStr}\r\n` +
    `--${boundary}--`;

  await driveFetch('https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart', {
    method: 'POST',
    headers: { 'Content-Type': `multipart/related; boundary=${boundary}` },
    body
  });
}

async function syncFromDrive(forcePull = false) {
  if (!driveState.connected) return;
  driveState.syncing = true;
  driveState.lastError = '';
  updateDriveBadge();
  try {
    const [remoteActive, remoteProjects] = await Promise.all([
      readDriveJson(GDRIVE_ACTIVE_FILE),
      readDriveJson(GDRIVE_PROJECTS_FILE)
    ]);

    if (remoteActive && remoteActive.confirmed && Array.isArray(remoteActive.history)) {
      const shouldRestore = forcePull || (!s.started && remoteActive.started) || ((remoteActive.updatedAt || 0) > (s.updatedAt || 0) && remoteActive.started);
      if (shouldRestore) {
        s = { ...fresh(), ...remoteActive };
        try { localStorage.setItem('one-song-free-v1', JSON.stringify(s)); } catch (e) {}
        render();
        fullSpeech = s.history.filter(h => h.role.startsWith('조력자')).at(-1)?.text || '구글 드라이브에서 마지막 작업을 불러왔어요!';
        if ($('speech')) $('speech').textContent = fullSpeech;
        toast('구글 드라이브에서 마지막 작업을 불러왔어요!');
      } else if (s.started) {
        await writeDriveJson(GDRIVE_ACTIVE_FILE, s);
      }
    } else if (s.started) {
      await writeDriveJson(GDRIVE_ACTIVE_FILE, s);
    }

    if (Array.isArray(remoteProjects)) {
      const map = new Map();
      try {
        const localList = JSON.parse(localStorage.getItem('one-song-projects-v1') || '[]');
        if (Array.isArray(localList)) localList.forEach(item => map.set(item.id, item));
      } catch (e) {}
      remoteProjects.forEach(item => {
        const prev = map.get(item.id);
        if (!prev || (item.updatedAt || 0) >= (prev.updatedAt || 0)) {
          map.set(item.id, item);
        }
      });
      const merged = [...map.values()].sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0)).slice(0, 30);
      try { localStorage.setItem('one-song-projects-v1', JSON.stringify(merged)); } catch (e) {}
      if (merged.length !== remoteProjects.length) {
        await writeDriveJson(GDRIVE_PROJECTS_FILE, merged);
      }
    } else {
      const localList = getSavedProjectsList();
      if (localList.length) {
        await writeDriveJson(GDRIVE_PROJECTS_FILE, localList);
      }
    }

    driveState.lastSyncedAt = Date.now();
  } catch (err) {
    console.warn('구글 드라이브 동기화 실패:', err);
    driveState.lastError = '동기화 중 일시적 오류가 발생했어요.';
  } finally {
    driveState.syncing = false;
    updateDriveBadge();
  }
}

async function syncActiveToDrive(stateObj) {
  if (!driveState.connected) return;
  try {
    await writeDriveJson(GDRIVE_ACTIVE_FILE, stateObj);
    driveState.lastSyncedAt = Date.now();
    driveState.lastError = '';
    updateDriveBadge();
  } catch (err) {
    console.warn('구글 드라이브 자동 저장 지연:', err);
  }
}

async function syncProjectsToDrive() {
  if (!driveState.connected) return;
  try {
    const list = getSavedProjectsList();
    await writeDriveJson(GDRIVE_PROJECTS_FILE, list);
    driveState.lastSyncedAt = Date.now();
  } catch (err) {
    console.warn('구글 드라이브 보관함 동기화 실패:', err);
  }
}

function connectGoogleDrive() {
  const inputEl = $('gdriveClientIdInput');
  const clientId = (inputEl ? inputEl.value : getDriveConfig().clientId).trim();
  if (!clientId) {
    toast('Google OAuth 클라이언트 ID를 입력해 주세요.');
    inputEl?.focus();
    return;
  }
  if (location.protocol === 'file:') {
    toast('로컬 파일(file://)에서는 Google 로그인이 차단됩니다. GitHub Pages 또는 localhost에서 열어주세요.');
    return;
  }
  if (!window.google?.accounts?.oauth2) {
    toast('Google 로그인 스크립트를 불러오는 중입니다. 잠시 후 다시 시도해 주세요.');
    return;
  }

  saveDriveConfig({ clientId });

  if (!driveTokenClient || driveClientIdInited !== clientId) {
    driveClientIdInited = clientId;
    driveTokenClient = window.google.accounts.oauth2.initTokenClient({
      client_id: clientId,
      scope: GDRIVE_SCOPE,
      callback: async (resp) => {
        if (resp.error) {
          driveState.connected = false;
          driveState.lastError = 'Google 로그인에 실패했거나 취소되었습니다.';
          updateDriveBadge();
          toast(driveState.lastError);
          return;
        }
        driveState.token = resp.access_token;
        driveState.expiresAt = Date.now() + (Number(resp.expires_in) || 3600) * 1000;
        driveState.connected = true;
        driveState.lastError = '';
        updateDriveBadge();
        closeModal();
        toast('구글 드라이브가 연결되었습니다! 자동 저장이 활성화되었어요.');
        await syncFromDrive(false);
      }
    });
  }

  driveTokenClient.requestAccessToken();
}

function disconnectGoogleDrive() {
  if (driveState.token && window.google?.accounts?.oauth2?.revoke) {
    try { window.google.accounts.oauth2.revoke(driveState.token); } catch (e) {}
  }
  driveState.token = '';
  driveState.expiresAt = 0;
  driveState.connected = false;
  driveState.lastError = '';
  updateDriveBadge();
  driveSettingsView();
  toast('구글 드라이브 연결을 해제했어요.');
}

async function manualSyncDrive(forcePull = false) {
  if (!driveState.connected) {
    toast('먼저 구글 드라이브를 연결해 주세요.');
    return;
  }
  if (forcePull) {
    await syncFromDrive(true);
  } else {
    await Promise.all([syncActiveToDrive(s), syncProjectsToDrive()]);
    toast('현재 작업과 보관함을 구글 드라이브에 저장했어요!');
  }
  if ($('overlay').innerHTML) driveSettingsView();
}

function driveSettingsView() {
  const cfg = getDriveConfig();
  const isFileProto = location.protocol === 'file:';
  const lastSyncStr = driveState.lastSyncedAt
    ? new Date(driveState.lastSyncedAt).toLocaleTimeString('ko-KR', { hour: '2-digit', minute: '2-digit', second: '2-digit' })
    : '기록 없음';

  modal('구글 드라이브 자동 저장', `
    <p class="muted">구글 드라이브의 <b>앱 전용 숨김 폴더(appDataFolder)</b>에 현재 작업과 보관함을 자동 저장합니다. 다른 컴퓨터에서 같은 구글 계정으로 접속하면 바로 이어서 작업할 수 있어요.</p>
    ${isFileProto ? '<div class="notice" style="margin:8px 0;background:#fff4e5;color:#8a4b08">현재 <code>file://</code> 경로로 열려 있어 Google 로그인이 제한됩니다. GitHub Pages 또는 <code>http://localhost</code> 주소에서 연결해 주세요.</div>' : ''}
    <div class="notice" style="margin:8px 0">
      <b>연결 상태:</b> ${driveState.connected ? `연결됨 · 자동 저장 작동 중 (마지막 동기화: ${lastSyncStr})` : (driveState.lastError || '미연결 (현재 브라우저에만 저장 중)')}
    </div>
    <label>Google OAuth 클라이언트 ID (웹 애플리케이션)
      <input type="text" id="gdriveClientIdInput" placeholder="1234567890-xxxx.apps.googleusercontent.com" value="${esc(cfg.clientId)}">
    </label>
    <p class="footer-note">클라이언트 ID는 공개 키이며 브라우저에 저장됩니다. GitHub Pages 배포 시 <code>app.js</code>의 <code>DEFAULT_GDRIVE_CLIENT_ID</code>에 넣어두면 새 컴퓨터에서도 입력 없이 바로 로그인할 수 있어요.</p>
    <div class="row wrap" style="margin-top:12px">
      ${driveState.connected ? `
        <button class="small grow" onclick="manualSyncDrive(false)">지금 저장</button>
        <button class="small grow" onclick="manualSyncDrive(true)">드라이브에서 불러오기</button>
        <button class="small danger" onclick="disconnectGoogleDrive()">연결 해제</button>
      ` : `
        <button class="primary wide" onclick="connectGoogleDrive()">Google 드라이브 연결 (로그인)</button>
      `}
    </div>
  `);
}

const $ = id => document.getElementById(id);
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));

/**
 * =========================================================================
 * 하이브리드 AI 브리지 엔진
 * 1순위: 사용자가 직접 등록한 Gemini API 키 (최신 Gemini 2.5/3.0 모델 직접 호출)
 * 2순위: 캔버스 내장 Gemini 3 Flash 자동 주입 환경 (API 키 미입력 시 자동 시도)
 * 3순위: 외부 단독 실행 시 Pollinations 무키 무료 엔드포인트 & 내장 엔진 폴백
 * =========================================================================
 */
let aiBusy = false;

function getAiConfig() {
  try {
    return JSON.parse(localStorage.getItem('one-song-ai-config-v1') || '{}');
  } catch (e) {
    return {};
  }
}

function saveAiConfig(cfg) {
  try {
    localStorage.setItem('one-song-ai-config-v1', JSON.stringify(cfg));
  } catch (e) {}
  updateAiBadge();
}

function updateAiBadge() {
  const cfg = getAiConfig();
  const txt = $('aiStatusText');
  if (!txt || aiBusy) return;
  if (cfg.apiKey && cfg.apiKey.trim()) {
    const modelLabel = cfg.model || 'gemini-2.5-flash';
    txt.textContent = `개인 Gemini API 연결됨 (${modelLabel})`;
  } else {
    txt.textContent = 'AI 작곡 조력자 연결됨 · 기본 무료 모드';
  }
}

function aiSettingsView() {
  const cfg = getAiConfig();
  const hasKey = Boolean(cfg.apiKey && cfg.apiKey.trim());
  modal('AI 연결 및 API 키 설정', `
    <p class="muted">기본 상태에서는 API 키 없이도 바로 작동합니다. Google AI Studio에서 발급받은 무료·유료 Gemini API 키를 연결하면 훨씬 정교한 작사와 추천을 받을 수 있어요.</p>
    <label>연결 모드
      <select id="aiModeSelect" onchange="toggleApiKeyInput()">
        <option value="free" ${!hasKey ? 'selected' : ''}>기본 모드 (API 키 없이 무료/내장 AI 사용)</option>
        <option value="custom" ${hasKey ? 'selected' : ''}>개인 Gemini API 키 연결 (고품질 모드)</option>
      </select>
    </label>
    <div id="customKeyBox" style="${hasKey ? '' : 'display:none'};margin-top:8px;padding:10px;background:#f8f6fc;border-radius:10px;border:1px solid #e6e0f2">
      <label style="margin-top:0">Gemini API Key
        <input type="password" id="geminiApiKeyInput" placeholder="AIzaSy... 형태의 키를 붙여넣으세요" value="${esc(cfg.apiKey || '')}" style="width:100%">
      </label>
      <label>사용할 Gemini 모델
        <select id="geminiModelSelect">
          <option value="gemini-2.5-flash" ${(cfg.model || 'gemini-2.5-flash') === 'gemini-2.5-flash' ? 'selected' : ''}>Gemini 2.5 Flash (빠르고 균형 잡힌 추천 모델)</option>
          <option value="gemini-2.5-pro" ${cfg.model === 'gemini-2.5-pro' ? 'selected' : ''}>Gemini 2.5 Pro (깊이 있는 작사·고성능 추론)</option>
          <option value="gemini-3-flash-preview" ${cfg.model === 'gemini-3-flash-preview' ? 'selected' : ''}>Gemini 3.0 Flash Preview (차세대 고속 모델)</option>
        </select>
      </label>
      <p class="footer-note">입력하신 키는 외부 서버로 전송되지 않고 오직 현재 브라우저 내부에만 저장됩니다.</p>
    </div>
    <div class="row" style="margin-top:12px">
      ${hasKey ? `<button class="danger" onclick="clearCustomApiKey()">키 해제</button>` : ''}
      <button class="primary grow" onclick="applyAiSettings()">설정 저장</button>
    </div>
  `);
}

function toggleApiKeyInput() {
  const mode = $('aiModeSelect')?.value;
  const box = $('customKeyBox');
  if (box) box.style.display = mode === 'custom' ? 'block' : 'none';
}

function applyAiSettings() {
  const mode = $('aiModeSelect')?.value;
  if (mode === 'free') {
    saveAiConfig({ apiKey: '', model: 'gemini-2.5-flash' });
    closeModal();
    toast('기본 무료 AI 모드로 전환되었어요.');
    return;
  }
  const key = $('geminiApiKeyInput')?.value.trim() || '';
  const model = $('geminiModelSelect')?.value || 'gemini-2.5-flash';
  if (!key) {
    toast('Gemini API 키를 입력해 주세요.');
    $('geminiApiKeyInput')?.focus();
    return;
  }
  saveAiConfig({ apiKey: key, model });
  closeModal();
  toast(`개인 Gemini API 키(${model})가 연결되었어요!`);
}

function clearCustomApiKey() {
  saveAiConfig({ apiKey: '', model: 'gemini-2.5-flash' });
  closeModal();
  toast('API 키 연결을 해제하고 기본 모드로 돌아왔어요.');
}

function setAiBusy(busy, label) {
  aiBusy = busy;
  const dot = $('aiDot');
  const txt = $('aiStatusText');
  if (dot) dot.classList.toggle('busy', busy);
  if (txt) {
    if (label) {
      txt.textContent = label;
    } else if (busy) {
      txt.textContent = 'AI가 음악적 영감을 떠올리는 중…';
    } else {
      updateAiBadge();
    }
  }
}

async function requestGeminiDirect(apiKey, model, systemPrompt, userPrompt) {
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(apiKey)}`;
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), 18000);
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      signal: controller.signal,
      body: JSON.stringify({
        contents: [{ parts: [{ text: userPrompt }] }],
        systemInstruction: { parts: [{ text: systemPrompt }] }
      })
    });
    clearTimeout(timeoutId);
    if (!res.ok) throw new Error('Gemini HTTP ' + res.status);
    const data = await res.json();
    const text = data?.candidates?.[0]?.content?.parts?.[0]?.text || '';
    if (!text.trim()) throw new Error('Empty Gemini response');
    return text.trim();
  } catch (e) {
    clearTimeout(timeoutId);
    throw e;
  }
}

async function callAI(systemPrompt, userPrompt, fallbackFn) {
  setAiBusy(true);
  const cfg = getAiConfig();

  // 1순위: 사용자가 직접 등록한 개인 Gemini API 키가 있는 경우
  if (cfg.apiKey && cfg.apiKey.trim()) {
    try {
      const text = await requestGeminiDirect(cfg.apiKey.trim(), cfg.model || 'gemini-2.5-flash', systemPrompt, userPrompt);
      setAiBusy(false);
      return text;
    } catch (err) {
      console.warn('개인 Gemini API 호출 실패, 기본 AI로 자동 전환합니다:', err);
      toast('개인 API 키 응답이 지연되어 기본 AI로 전환했어요.');
    }
  }

  // 2순위: 캔버스 내장 Gemini 자동 주입 환경 시도 (API 키 빈 문자열 호출)
  try {
    const text = await requestGeminiDirect('', 'gemini-3-flash-preview', systemPrompt, userPrompt);
    setAiBusy(false);
    return text;
  } catch (_) {
    // 캔버스 바깥(단독 HTML 실행 등)에서는 3순위 무키 무료 AI로 자연스럽게 폴백
  }

  // 3순위: 외부 단독 실행용 무키 무료 엔드포인트 (Pollinations.ai)
  try {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 16000);

    const res = await fetch('https://text.pollinations.ai/', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      signal: controller.signal,
      body: JSON.stringify({
        messages: [
          { role: 'system', content: systemPrompt },
          { role: 'user', content: userPrompt }
        ],
        model: 'openai',
        seed: Math.floor(Math.random() * 100000),
        jsonMode: false
      })
    });
    clearTimeout(timeoutId);

    if (!res.ok) throw new Error('HTTP ' + res.status);
    let text = await res.text();

    try {
      const parsed = JSON.parse(text);
      if (parsed && typeof parsed === 'object') {
        text = parsed.choices?.[0]?.message?.content || parsed.content || parsed.text || text;
      }
    } catch (_) {}

    text = String(text || '').trim();
    if (!text || text.length < 2) throw new Error('Empty AI response');

    setAiBusy(false);
    return text;
  } catch (err) {
    console.warn('실시간 AI 엔드포인트 일시 지연, 내장 지능형 엔진으로 전환:', err);
    setAiBusy(false, 'AI 조력자 대기 중 · 내장 음악 엔진 보조 작동');
    return typeof fallbackFn === 'function' ? fallbackFn() : '';
  }
}

// 현재 사용자가 선택한 음악 재료 요약 헬퍼
function getMusicContextSummary() {
  const parts = [];
  for (const [k, items] of Object.entries(s.confirmed || {})) {
    if (items && items.length) {
      parts.push(`${bank[k]?.[1] || k}: ${items.map(choiceName).join(', ')}`);
    }
  }
  return parts.length ? parts.join(' / ') : '아직 세부 음악 요소 미선택 (자유로운 해석 가능)';
}

// 음악 데이터 은행
const bank = {
  mood: ['어떤 감정과 분위기를 소리로 표현할까요?','감정·분위기', [
    '따뜻한 위로|Warm comfort|잔잔한 온기와 안정감',
    '아련한 그리움|Nostalgia|기억과 여운을 살리는 정서',
    '희망과 설렘|Hopeful anticipation|앞으로 나아가는 밝은 기운',
    '익살스러운 긴장|Playful tension|긴장과 유머의 대비',
    '고독과 사색|Introspection|혼자만의 깊은 감정',
    '몽환적 신비|Dreamy mystery|현실과 환상의 경계'
  ],[
    '비장한 결의|Heroic resolve|강한 의지와 극적 긴장',
    '불안한 에너지|Restless energy|움직임과 불안정함',
    '차분한 무심함|Deadpan calm|절제된 감정과 대비',
    '달콤쌉싸름|Bittersweet|기쁨과 슬픔의 공존'
  ]],
  rhythm: ['어떤 리듬으로 마음의 움직임을 표현할까요?','리듬·박자',[
    '셔플 그루브|Shuffle groove|긴 음과 짧은 음이 교차하는 탄력',
    '스트레이트 8비트|Straight eighths|균등하게 이어지는 8분음표',
    '싱코페이션|Syncopation|예상과 다른 위치에 악센트',
    '하프타임|Half-time feel|기준 박자보다 느긋하게 느껴지는 그루브',
    '폴리리듬|Polyrhythm|다른 리듬 주기가 겹치는 방식',
    '포 온 더 플로어|Four-on-the-floor|매 박의 킥 드럼으로 만드는 추진력'
  ],[
    '브레이크비트|Breakbeat|분절적 드럼 패턴',
    '보사노바 리듬|Bossa nova rhythm|부드러운 당김음과 기타 리듬',
    '클라베|Clave rhythm|라틴 음악의 반복 타임라인',
    '오스티나토|Rhythmic ostinato|짧은 리듬의 반복',
    '스윙|Swing feel|유연한 재즈 타이밍',
    '변박|Odd meter|불규칙한 박자에서 생기는 개성'
  ]],
  genre: ['어떤 장르의 세계를 섞어보고 싶나요?','장르',[
    '어쿠스틱 싱어송라이터|Acoustic singer-songwriter|개인적인 가사와 소박한 편곡',
    '인디 팝|Indie pop|독립적인 감각과 팝 멜로디',
    '누 디스코|Nu-disco|디스코를 현대적으로 재해석',
    '신스팝|Synth-pop|신시사이저 중심의 팝',
    '재즈 퓨전|Jazz fusion|재즈 화성과 다양한 장르의 결합',
    '시네마틱 오케스트라|Cinematic orchestral|영상처럼 펼쳐지는 관현악'
  ],[
    '국악 퓨전|Korean traditional fusion|전통 악기와 현대 음악의 결합',
    '테크노|Techno|반복적 전자 리듬',
    '포크 록|Folk rock|포크와 록의 결합',
    '드림 팝|Dream pop|몽환적인 기타와 보컬',
    '뮤지컬|Musical theatre|서사와 극적 표현',
    '메탈|Metal|강렬한 기타와 리듬'
  ]],
  instrument: ['어떤 악기와 음색이 끌리나요?','악기·음색',[
    '나일론 기타|Nylon-string guitar|따뜻하고 부드러운 현의 질감',
    '업라이트 피아노|Upright piano|가까이 들리는 소박한 건반',
    '칼림바|Kalimba|맑고 짧게 울리는 금속 음색',
    '마림바|Marimba|둥글고 따뜻한 타악 음색',
    '아날로그 신스|Analog synth|유기적이고 풍부한 전자음',
    '콘트라베이스|Double bass|깊고 나무 같은 저음'
  ],[
    '뮤직박스|Music box|작고 반짝이는 기계적 음색',
    '일렉트릭 바이올린|Electric violin|선명하고 확장된 현악 음색',
    'TR-909|TR-909 drum machine|고전적인 전자 드럼 질감',
    '플라멩코 기타|Flamenco guitar|날카롭고 리드미컬한 기타',
    '해금|Haegeum|섬세한 마찰과 표현력이 있는 현악기',
    '앰비언트 패드|Ambient pad|공간을 넓게 채우는 지속음'
  ]],
  vocal: ['어떤 목소리와 가창 표현을 상상하나요?','보컬·창법',[
    '친밀한 속삭임|Intimate breathy vocal|가까이 이야기하는 듯한 음색',
    '말하듯 노래하기|Spoken-sung|말과 노래의 경계를 오가는 창법',
    '담담한 보컬|Restrained vocal|감정을 절제한 전달',
    '벨팅|Belting|강하고 열린 고음 표현',
    '팔세토|Falsetto|가볍고 공기감 있는 높은 음역',
    '겹겹이 쌓는 화음|Layered harmony|여러 보컬 층의 풍성함'
  ],[
    '그로울링|Growling|거친 저음과 강렬한 질감',
    '뮤지컬 창법|Theatrical vocal|극적이고 표현적인 전달',
    '콜 앤 리스폰스|Vocal call and response|서로 주고받는 가창',
    '아카펠라|A cappella|악기 없이 목소리 중심',
    '남성 저음|Low male vocal|묵직한 남성 음역',
    '여성 알토|Female alto|따뜻한 중저음'
  ]],
  era: ['어떤 시대의 감각과 질감을 입혀볼까요?','시대·질감',[
    '1970년대 아날로그|1970s analog warmth|따뜻한 테이프와 유기적 연주',
    '1980년대 신스|1980s synth texture|전자 신스와 시대 특유의 드럼',
    '1990년대 댄스|1990s dance texture|복고적인 클럽 리듬과 신스',
    '2000년대 팝|2000s pop production|명료한 멜로디와 팝 편곡',
    '현대적 미니멀|Modern minimal production|깔끔하고 절제된 음향',
    '로파이|Lo-fi texture|거친 녹음과 친근한 질감'
  ],[
    '빈티지 테이프|Vintage tape saturation|부드러운 포화와 질감',
    '8비트 칩튠|8-bit chiptune|초기 게임기 전자음',
    '미래적 사운드|Futuristic sound design|낯선 음색과 공간',
    '라이브 룸|Live room sound|실제 연주 공간의 자연스러움'
  ]],
  harmony: ['어떤 화성과 선율이 이야기를 움직일까요?','화성·선율',[
    '장조 화성|Major-key harmony|밝고 개방적인 조성',
    '단조 화성|Minor-key harmony|어둡거나 사색적인 조성',
    '모달 화성|Modal harmony|특정 선법의 독특한 색채',
    '지속 화음|Static harmony|한 화음에 오래 머무르는 방식',
    '반음 경과음|Chromatic passing tones|반음으로 연결하는 선율',
    '콜 앤 리스폰스|Melodic call and response|서로 응답하는 선율'
  ],[
    '재즈 확장 화음|Extended jazz chords|7·9·11화음의 색채',
    '펜타토닉|Pentatonic melody|다섯 음의 간결한 선율',
    '오스티나토|Melodic ostinato|반복 선율',
    '급격한 도약|Wide melodic leaps|음 사이의 큰 간격'
  ]],
  tempo: ['시간의 속도와 흐름은 어떤가요?','템포·에너지',[
    '느린 템포|Slow tempo|여백과 감정의 전달',
    '중간 템포|Mid-tempo|편안한 추진감',
    '빠른 템포|Fast tempo|활기와 긴장',
    '루바토|Rubato phrasing|표현을 위해 시간을 유연하게 늘이고 줄임',
    '점진적 가속|Accelerando|속도가 서서히 빨라짐',
    '점진적 감속|Ritardando|속도가 서서히 느려짐'
  ],[
    '급격한 템포 대비|Abrupt tempo contrast|구간 간 속도 변화',
    '일정한 추진력|Steady pulse|안정적인 박 유지',
    '크레셴도|Crescendo|점진적으로 커지는 강도',
    '브레이크다운|Breakdown|에너지를 낮추거나 요소를 덜어내는 구간'
  ]],
  space: ['어떤 공간과 음향의 인상을 만들까요?','공간·음향',[
    '가까운 드라이 사운드|Dry intimate sound|잔향이 적고 직접적인 소리',
    '넓은 홀 리버브|Hall reverb|넓은 공간에서 울리는 느낌',
    '스테레오 딜레이|Stereo delay|좌우로 퍼지는 반복음',
    '테이프 포화|Tape saturation|따뜻한 왜곡과 질감',
    '환경음|Field recordings|일상이나 자연의 소리',
    '갑작스러운 정적|Sudden silence|소리의 부재로 만드는 대비'
  ],[
    '리버스 효과|Reverse effects|역재생의 독특한 움직임',
    '글리치|Glitch effects|디지털 오류 같은 분절음',
    '멀리 있는 합창|Distant choir|공간 뒤편의 목소리',
    '필터 스윕|Filter sweep|주파수 변화에 따른 전환'
  ]],
  form: ['곡의 전개는 어떤 이야기를 닮았으면 하나요?','구조·전개',[
    '점진적 빌드업|Gradual build-up|점차 쌓이는 에너지',
    '강한 후렴 대비|Contrasting chorus|절과 후렴의 뚜렷한 대비',
    '아카펠라 브레이크|A cappella break|악기가 빠지는 순간',
    '미니멀 반복|Minimal repetition|작은 변화와 반복',
    '예상 밖의 반전|Unexpected transition|갑작스러운 전환',
    '잔잔한 여운|Gentle outro|서서히 사라지는 마무리'
  ],[
    '기악 간주|Instrumental interlude|보컬 사이의 악기 중심 구간',
    '콜백 모티프|Recurring motif|초반의 음악적 소재 재등장',
    '오케스트라 히트|Orchestral hit|순간적 강한 합주',
    '페이드아웃|Fade-out|서서히 줄어드는 소리'
  ]]
};

const cues = [
  '점진적 크레셴도|Gradual crescendo|점차 강해지는 음량',
  '드럼 진입|Drums enter|새로운 리듬 층',
  '친밀한 말하듯 가창|Intimate spoken-sung|말과 노래 사이의 표현',
  '겹겹이 쌓는 화음|Layered harmony|보컬 화음의 층',
  '피치카토|Pizzicato strings|현을 뜯는 짧은 음',
  '아카펠라 브레이크|A cappella break|악기 없는 순간',
  '갑작스러운 정적|Sudden silence|순간적 침묵',
  '그로울링|Growling vocal|거친 가창',
  '오케스트라 히트|Orchestral hit|강한 순간 합주',
  '뮤직박스 등장|Music box enters|반짝이는 질감',
  '리버브 확대|Expansive reverb|공간의 확장',
  '급격한 감속|Sudden ritardando|속도 변화'
];

const fresh = () => ({
  projectId: 'proj_' + Date.now(),
  stage:0, story:'', method:'ai', started:false, question:'', seen:[],
  confirmed:{}, skipped:[], pending:[], extra:{}, aiChoices:{}, direct:'', history:[],
  notice:false, lyrics:'', confirmedLyrics:'', previous:[], sections:[],
  sec:0, excludes:'', title:'', result:null, notes:[]
});

let s = fresh(), timer, fullSpeech = '', expanded = false, fadeTimer, cloudSaveTimer = null;
window.__cloudProjects = [];

// 초기 로드 시 기존 저장 데이터 복원
try {
  let x = JSON.parse(localStorage.getItem('one-song-free-v1'));
  if (x && x.confirmed && Array.isArray(x.history)) s = { ...fresh(), ...x };
} catch (e) {}

// 클라우드에서 복원된 상태가 도착하면 현재 세션에 안전하게 병합 반영
window.__applyRestoredState = function(restored) {
  if (!s.started && restored.started) {
    s = { ...fresh(), ...restored };
    render();
    fullSpeech = s.history.filter(h => h.role.startsWith('조력자')).at(-1)?.text || '이전 작업 상황을 자동으로 불러왔어요!';
    if ($('speech')) $('speech').textContent = fullSpeech;
    toast('이전에 작업하던 내용을 자동으로 불러왔어요!');
  }
};

function save() {
  s.updatedAt = Date.now();
  try { localStorage.setItem('one-song-free-v1', JSON.stringify(s)); } catch (e) {}
  clearTimeout(cloudSaveTimer);
  cloudSaveTimer = setTimeout(() => {
    window.__syncActiveWorkToCloud?.(s);
    syncActiveToDrive(s);
  }, 1000);
}

function getSavedProjectsList() {
  const map = new Map();
  try {
    const localList = JSON.parse(localStorage.getItem('one-song-projects-v1') || '[]');
    if (Array.isArray(localList)) {
      localList.forEach(item => map.set(item.id, item));
    }
  } catch (e) {}
  if (Array.isArray(window.__cloudProjects)) {
    window.__cloudProjects.forEach(item => map.set(item.id, item));
  }
  return [...map.values()].sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
}

async function saveCurrentProject(customName = '') {
  const title = (customName || s.title || s.story || '나의 첫 번째 곡').trim().slice(0, 36);
  const pid = s.projectId || ('proj_' + Date.now());
  s.projectId = pid;
  if (!s.title && customName) s.title = customName.trim();

  const recordItem = {
    id: pid,
    title,
    story: (s.story || '').slice(0, 60),
    stage: s.stage || 0,
    payload: JSON.stringify(s),
    updatedAt: Date.now()
  };

  try {
    const list = getSavedProjectsList().filter(x => x.id !== pid);
    list.unshift(recordItem);
    localStorage.setItem('one-song-projects-v1', JSON.stringify(list.slice(0, 30)));
  } catch (e) {}

  await window.__saveNamedProjectToCloud?.(pid, title, s);
  save();
  syncProjectsToDrive();
  toast(`"${title}" 작업 상황이 안전하게 저장되었어요!`);
}

function projectsView() {
  const list = getSavedProjectsList();
  const stageNames = ['자유 탐색', '가사 창작', '음악적 연출', '최종 결과'];
  modal('작업 보관함 · 자동 저장됨', `
    <p class="muted">모든 변경사항은 자동으로 저장되어 다음에 다시 열어도 이어서 작업할 수 있어요. 여러 곡을 따로 보관하려면 아래에서 저장하세요.</p>
    <div class="row" style="margin:10px 0 12px">
      <input type="text" id="saveProjName" placeholder="저장할 작업 이름 (예: 비 오는 날의 재즈)" value="${esc(s.title || (s.story || '').slice(0, 20))}">
      <button class="primary" style="white-space:nowrap" onclick="saveFromModal()">현재 작업 저장</button>
    </div>
    <div style="border-top:1px solid var(--line);padding-top:8px">
      <div class="eyebrow" style="margin-bottom:6px">저장된 작업 목록 (${list.length})</div>
      ${list.length ? list.map(p => {
        const dt = p.updatedAt ? new Date(p.updatedAt).toLocaleString('ko-KR', { month:'short', day:'numeric', hour:'2-digit', minute:'2-digit' }) : '';
        return `
          <div class="listrow">
            <div class="grow">
              <strong>${esc(p.title)}</strong> <span class="chip" style="font-size:11px;padding:1px 7px">${stageNames[p.stage || 0] || '탐색'}</span>
              <div class="muted">${esc(p.story || '사연 없음')} · ${esc(dt)}</div>
            </div>
            <button class="small primary" onclick="loadProjectById('${esc(p.id)}')">불러오기</button>
            <button class="small danger" onclick="deleteProjectById('${esc(p.id)}')">삭제</button>
          </div>
        `;
      }).join('') : '<p class="muted" style="padding:12px 0">아직 별도로 저장한 작업이 없어요. 현재 진행 중인 작업은 자동으로 유지됩니다.</p>'}
    </div>
  `);
}

async function saveFromModal() {
  const name = $('saveProjName')?.value.trim();
  await saveCurrentProject(name);
  projectsView();
}

function loadProjectById(pid) {
  const item = getSavedProjectsList().find(x => x.id === pid);
  if (!item || !item.payload) {
    toast('불러올 작업 데이터를 찾지 못했어요.');
    return;
  }
  try {
    const parsed = JSON.parse(item.payload);
    s = { ...fresh(), ...parsed };
    closeModal();
    render();
    fullSpeech = s.history.filter(h => h.role.startsWith('조력자')).at(-1)?.text || '저장된 작업을 불러왔어요!';
    if ($('speech')) $('speech').textContent = fullSpeech;
    toast(`"${item.title}" 작업을 불러왔어요!`);
  } catch (e) {
    toast('작업 데이터를 불러오는 중 오류가 발생했어요.');
  }
}

async function deleteProjectById(pid) {
  try {
    const list = getSavedProjectsList().filter(x => x.id !== pid);
    localStorage.setItem('one-song-projects-v1', JSON.stringify(list));
  } catch (e) {}
  await window.__deleteNamedProjectFromCloud?.(pid);
  syncProjectsToDrive();
  projectsView();
  toast('저장된 작업을 삭제했어요');
}

function toast(t) {
  $('toast').textContent = t;
  $('toast').classList.remove('hidden');
  clearTimeout(toast.t);
  toast.t = setTimeout(() => $('toast').classList.add('hidden'), 2000);
}

function closeModal() { $('overlay').innerHTML = ''; }

function modal(title, body) {
  $('overlay').innerHTML = `<div class="modal-back" onclick="if(event.target===this)closeModal()"><section class="modal" role="dialog" aria-modal="true"><div class="row" style="margin:0"><h2 class="grow">${esc(title)}</h2><button class="ghost" onclick="closeModal()" aria-label="닫기">✕</button></div>${body}</section></div>`;
  $('overlay').querySelector('.modal').focus?.();
}

function confirmBox(title, body, fn, label = '확인') {
  modal(title, `<p>${esc(body)}</p><div class="row"><button class="grow" onclick="closeModal()">계속 직접 만들기</button><button class="primary grow" id="confirmYes">${esc(label)}</button></div>`);
  $('confirmYes').onclick = () => { closeModal(); fn(); };
}

function record(role, text) {
  s.history.push({ role, text });
  save();
}

function talk(t, animate = true) {
  fullSpeech = t;
  expanded = false;
  clearInterval(timer);
  clearTimeout(fadeTimer);
  $('speech').classList.remove('expanded');
  $('speech').textContent = animate ? '' : t;
  record('조력자 · AI', t);
  if (!animate) return;
  let i = 0, chars = Array.from(t);
  $('main').style.opacity = '.15';
  timer = setInterval(() => {
    i += 3;
    $('speech').textContent = chars.slice(0, i).join('');
    if (i >= chars.length) finishSpeech();
  }, 35);
}

function finishSpeech() {
  clearInterval(timer);
  $('speech').textContent = fullSpeech;
  $('main').style.opacity = '1';
  $('main').classList.remove('fade');
  void $('main').offsetWidth;
  $('main').classList.add('fade');
}

$('speech').onclick = finishSpeech;
$('speech').onkeydown = e => {
  if (e.key === 'Enter' || e.key === ' ') {
    e.preventDefault();
    finishSpeech();
  }
};

function expandSpeech() {
  finishSpeech();
  expanded = !expanded;
  $('speech').classList.toggle('expanded', expanded);
}

function vals() {
  return Object.values(s.confirmed).flat();
}

function fish() {
  let n = Object.keys(s.confirmed).filter(k => s.confirmed[k]?.length).length;
  let positions = [[8,17],[27,10],[24,25],[6,28],[34,22],[15,8],[17,21],[35,8],[4,8],[30,30]];
  $('tank').innerHTML = n
    ? positions.slice(0, Math.min(n, 10)).map((p, i) => `<span class="fish" style="left:${p[0]}px;top:${p[1]}px;color:${['#6b4fa3','#297c91','#b47b3b','#a8588e'][i%4]};animation-delay:${i*.27}s">${['♪','♫','♩'][i%3]}</span>`).join('')
    : '<span class="empty">♪</span>';
  $('tank').onclick = statusView;
}

function tabs() {
  let names = ['자유 탐색', '가사 창작', '음악적 연출', '최종 결과'];
  $('tabs').innerHTML = names.map((n, i) => `<button class="${s.stage === i ? 'active' : ''}" ${!s.started || (i === 1 && s.method === 'none') || (i === 2 && !s.confirmedLyrics && s.method !== 'none') || (i === 3 && !s.result) ? 'disabled' : ''} onclick="go(${i})">${n}</button>`).join('');
}

function action(label, icon, fn, primary = false) {
  return `<button aria-label="${esc(label)}" class="action ${primary ? 'primary' : ''}" onclick="${fn}"><span>${icon}</span>${label}</button>`;
}

function render() {
  save();
  fish();
  tabs();
  $('ai').classList.toggle('hidden', !s.started);
  $('foot').classList.toggle('hidden', !s.started);
  $('main').className = 'main';
  $('main').style.opacity = '1';
  if (!s.started) { startView(); return; }
  if (s.stage === 0) explore();
  if (s.stage === 1) lyricView();
  if (s.stage === 2) arrangeView();
  if (s.stage === 3) resultView();
  $('chat').placeholder = [
    '원하는 음악을 자유롭게 이야기…',
    '가사 수정 요청 또는 자유 대화…',
    '원하는 연출을 이야기…',
    '보완하고 싶은 내용을 이야기…'
  ][s.stage];
  $('actions').innerHTML = s.stage === 0
    ? action('AI로 완성', '✦', 'finishConfirm()') + action(s.method === 'none' ? '연출하기' : '가사 만들기', '▤', 'toLyrics()') + action('이어서 만들기', '➜', 'nextQuestion()', true)
    : s.stage === 1
      ? action('AI 다듬기', '✦', 'polishLyrics()') + action('이전 초안', '↶', 'restoreLyrics()') + action('가사 확정 · 연출', '➜', 'confirmLyrics()', true)
      : s.stage === 2
        ? action('AI 연출 추천', '✦', 'recommendCue()') + action('연출 현황', '≡', 'cueOverview()') + action('프롬프트 완성', '➜', 'finishConfirm()', true)
        : action('음악 탐색', '♫', 'go(0)') + action(s.method === 'none' ? '연출 수정' : '가사 수정', '✎', s.method === 'none' ? 'go(2)' : 'go(1)') + action('연출 수정', '≡', 'go(2)');
}

function startView() {
  $('main').classList.add('scroll');
  $('main').innerHTML = `
    <div class="start">
      <div class="eyebrow">YOUR STORY, YOUR SONG</div>
      <h2 class="hero">오늘의 이야기가<br><em>한 곡</em>이 되는 순간.</h2>
      <p class="muted">정답은 없어요. 어떤 감정, 상상, 취향도 음악의 재료가 될 수 있습니다.</p>
      <textarea id="story" placeholder="어떤 음악을 만들고 싶나요? 자유롭게 이야기해 주세요.">${esc(s.story)}</textarea>
      <div class="examples">${['마음은 급한데 속도가 안 나와', '어린 시절이 그리워', '신나는 90년대 댄스곡', '세상에 없는 이상한 음악'].map(x => `<button onclick="$('story').value=this.textContent">${x}</button>`).join('')}</div>
      <h3>가사는 어떻게 만들까요?</h3>
      <div class="methods">${[['own', '준비한 가사가 있어요'], ['ai', 'AI가 가사를 만들어 주세요'], ['none', '가사 없는 음악을 만들고 싶어요']].map(([v, n]) => `<label><input type="radio" name="method" value="${v}" ${s.method === v ? 'checked' : ''}>${n}</label>`).join('')}</div>
      <button class="primary wide" onclick="begin()">나의 음악 만들기 →</button>
      <p class="footer-note" style="margin-top:10px">API 키 입력이나 로그인 없이 AI 작곡 조력자와 바로 대화하며 곡을 만들 수 있습니다.</p>
    </div>
  `;
}

function begin() {
  let story = $('story').value.trim();
  if (!story) { toast('이야기를 입력해 주세요.'); return; }
  s.story = story;
  s.method = document.querySelector('input[name=method]:checked').value;
  s.started = true;
  s.stage = 0;
  record('나', story);
  pickQuestion();
  render();
  talk(`“${story.slice(0, 75)}${story.length > 75 ? '…' : ''}”에서 출발해 볼게요. ${firstComment()}`);
}

function firstComment() {
  return {
    rhythm: '마음의 움직임을 리듬으로 풀어보면 어떨까요?',
    genre: '장르의 색깔부터 자유롭게 찾아볼까요?',
    mood: '이 이야기의 감정을 어떤 색으로 표현할지 생각해 볼까요?',
    instrument: '어떤 소리가 이 이야기를 닮았는지 찾아봐요.'
  }[s.question] || '이야기에 어울리는 소리부터 찾아볼까요?';
}

function pickQuestion() {
  let order = /급|속도|박자|춤|달리/.test(s.story)
    ? ['rhythm', 'tempo', 'instrument', 'vocal', 'harmony', 'era', 'genre', 'mood', 'space', 'form']
    : /90|80|복고|댄스|장르|EDM/i.test(s.story)
      ? ['genre', 'era', 'rhythm', 'instrument', 'tempo', 'vocal', 'harmony', 'space', 'mood', 'form']
      : /그리|슬프|힘들|사랑|위로/.test(s.story)
        ? ['mood', 'vocal', 'instrument', 'harmony', 'tempo', 'genre', 'rhythm', 'era', 'space', 'form']
        : ['mood', 'genre', 'instrument', 'rhythm', 'harmony', 'tempo', 'era', 'vocal', 'space', 'form'];
  let last = s.seen.at(-1);
  if (last === 'rhythm' && s.confirmed.rhythm?.some(x => /shuffle|syncopation/i.test(x))) {
    order = ['tempo', 'instrument', ...order];
  }
  if (s.method === 'none') order = order.filter(k => k !== 'vocal');
  let next = order.find(k => !s.seen.includes(k));
  if (!next) {
    next = order[(s.seen.length) % order.length];
    s.seen = [];
  }
  s.question = next;
  s.seen.push(next);
  s.pending = [...(s.confirmed[next] || [])];
  s.direct = '';
}

function options() {
  let b = bank[s.question];
  let aiAdded = (s.aiChoices && s.aiChoices[s.question]) || [];
  return [...new Set([...b[2], ...(s.extra[s.question] ? b[3] : []), ...aiAdded, ...(s.confirmed[s.question] || [])])];
}
function choiceName(x) { return x.split('|')[0]; }
function english(x) { return x.split('|')[1] || x; }
function description(x) { return x.split('|')[2] || '직접 입력한 표현입니다.'; }

function explore() {
  if (!s.question || !bank[s.question]) s.question = 'mood';
  let b = bank[s.question];
  $('main').innerHTML = `
    <div class="question">
      <div class="eyebrow">${b[1]} · 자유 탐색</div>
      <h2>${b[0]}</h2>
      <div class="muted">여러 가지를 함께 선택하거나, ＋ 더 보기로 AI 추천을 받아보세요.</div>
    </div>
    <div class="toolbar">
      <input id="search" placeholder="선택지 검색" aria-label="선택지 검색" oninput="drawChoices()">
      <button title="전체 선택 해제" aria-label="전체 선택 해제" onclick="clearPending()">↶</button>
    </div>
    <div class="choice-list" id="choices"></div>
    <input class="direct" id="direct" placeholder="원하는 요소 직접 입력…" value="${esc(s.direct)}" oninput="s.direct=this.value;save()">
    <div class="quick">
      <button id="selectedCount" onclick="pendingView()"></button>
      <button onclick="moreChoices()">＋ 더 보기</button>
      <button onclick="nextQuestion(true)">건너뛰기</button>
    </div>
  `;
  drawChoices();
}

function drawChoices() {
  let q = ($('search')?.value || '').toLowerCase();
  let b = bank[s.question];
  let aiAdded = (s.aiChoices && s.aiChoices[s.question]) || [];
  let groups = [
    ['기본 탐색', b[2]],
    ['✦ AI 맞춤 추천', aiAdded],
    ['추가 탐색', s.extra[s.question] ? b[3] : []],
    ['이전 직접 입력', options().filter(x => !b[2].includes(x) && !b[3].includes(x) && !aiAdded.includes(x))]
  ];
  let html = '';
  groups.forEach(([label, items]) => {
    let f = items.filter(x => x.toLowerCase().includes(q));
    if (!f.length) return;
    html += `<div class="group-title">${label}</div>` + f.map(x => {
      let idx = options().indexOf(x);
      return `<div class="choice ${s.pending.includes(x) ? 'selected' : ''}"><label><input type="checkbox" data-index="${idx}" ${s.pending.includes(x) ? 'checked' : ''} onchange="toggleChoice(${idx},this.checked)"><span><strong>${esc(choiceName(x))}</strong><small>${esc(english(x))}</small></span></label><button class="info" aria-label="${esc(choiceName(x))} 설명" onclick="infoChoice(${idx})">ⓘ</button></div>`;
    }).join('');
  });
  $('choices').innerHTML = html || '<p style="padding:16px" class="muted">검색 결과가 없어요. 직접 입력할 수 있습니다.</p>';
  $('selectedCount').textContent = `선택 ${s.pending.length}개 · 상세`;
}

function toggleChoice(i, on) {
  let x = options()[i];
  if (on && !s.pending.includes(x)) s.pending.push(x);
  if (!on) s.pending = s.pending.filter(v => v !== x);
  let el = $('choices').querySelector(`[data-index="${i}"]`);
  el?.closest('.choice').classList.toggle('selected', on);
  $('selectedCount').textContent = `선택 ${s.pending.length}개 · 상세`;
  save();
}

function clearPending() { s.pending = []; drawChoices(); save(); }
async function moreChoices() {
  if (aiBusy) return;
  const qKey = s.question;
  const b = bank[qKey];
  const el = $('choices');
  const top = el ? el.scrollTop : 0;

  if (!s.aiChoices) s.aiChoices = {};
  if (!s.aiChoices[qKey]) s.aiChoices[qKey] = [];

  const existingNames = options().map(choiceName).join(', ');
  toast('✦ AI가 사연에 어울리는 새로운 선택지를 찾고 있어요…');

  const raw = await callAI(
    '당신은 창의적인 한국어 AI 작곡 조력자입니다. 사용자의 사연, 누적된 음악 재료, 그리고 현재 탐색 중인 음악 카테고리에 딱 맞는 독창적이고 구체적인 선택지 4가지를 새로 추천하세요. 기존 목록과 중복되지 않게 작성하고, 반드시 한 줄에 하나씩 "한국어명칭|English Music Term|이 사연에 어울리는 이유나 음악적 효과 한 줄 설명" 형식으로만 4줄 출력하세요. 번호나 부연 설명은 절대 쓰지 마세요.',
    `사용자 사연: "${s.story}"\n현재 탐색 카테고리: ${b[1]} (${b[0]})\n누적 선택된 음악 재료: ${getMusicContextSummary()}\n이미 표시된 선택지(제외할 것): ${existingNames}`,
    () => {
      // 오프라인/지연 시 기본 확장 풀이 남아있다면 활용
      return !s.extra[qKey] ? b[3].join('\n') : '';
    }
  );

  const newItems = raw
    .split('\n')
    .map(line => line.replace(/^[-*•\d.)\s]+/, '').trim())
    .filter(line => {
      const parts = line.split('|');
      return parts.length >= 2 && parts[0].trim() && parts[1].trim();
    })
    .map(line => {
      const parts = line.split('|').map(p => p.trim());
      return `${parts[0]}|${parts[1]}|${parts[2] || 'AI가 사연과 분위기에 맞춰 추천한 요소입니다.'}`;
    })
    .filter(item => !options().some(ex => choiceName(ex) === choiceName(item)));

  if (newItems.length > 0) {
    s.aiChoices[qKey] = [...s.aiChoices[qKey], ...newItems];
    drawChoices();
    if (el) el.scrollTop = top;
    save();
    toast(`✦ AI가 새로운 선택지 ${newItems.length}개를 추가했어요!`);
  } else if (!s.extra[qKey]) {
    s.extra[qKey] = true;
    drawChoices();
    if (el) el.scrollTop = top;
    save();
    toast('기존 선택을 유지하고 추가 예시를 열었어요');
  } else {
    toast('새로운 아이디어를 더 찾지 못했어요. 하단 입력란에 직접 적어보실 수도 있어요!');
  }
}

function infoChoice(i) {
  let x = options()[i];
  modal(choiceName(x), `<div class="eyebrow">${esc(english(x))}</div><p><b>기본 개념</b> · ${esc(description(x))}</p><p><b>표현 효과</b> · 곡의 ${esc(bank[s.question][1])}에 새로운 인상을 더할 수 있어요.</p><p class="muted">실제 Suno 반영은 생성 결과에 따라 다릅니다. 설명 열람은 선택에 반영되지 않습니다.</p><button class="wide" onclick="closeModal()">닫기</button>`);
}

function pendingView() {
  modal('현재 선택', s.pending.map(x => `<p>${esc(choiceName(x))} <span class="muted">${esc(english(x))}</span></p>`).join('') || '<p>아직 선택하지 않았어요.</p>');
}

function nextQuestion(skip = false) {
  finishSpeech();
  let old = s.question, chosen = [...s.pending];
  if (s.direct.trim()) chosen.push(s.direct.trim() + '|' + s.direct.trim() + '|직접 입력');
  if (!skip && !chosen.length) { toast('선택하거나 건너뛰기를 눌러주세요.'); return; }
  if (!skip) {
    s.confirmed[old] = [...new Set(chosen)];
    s.result = null;
    record('나', bank[old][1] + ': ' + chosen.map(choiceName).join(', '));
  } else {
    s.skipped.push(old);
    record('나', bank[old][1] + ' 탐색 건너뛰기');
  }
  pickQuestion();
  render();
  let msg = skip
    ? '이 부분은 열어둔 채 다른 가능성을 찾아볼게요.'
    : `${chosen.map(choiceName).join('와 ')}${chosen.length > 1 ? '의 조합' : '의 느낌'}을 곡의 재료로 담았어요. ${description(chosen[0])}이(가) 새로운 색을 만들 수 있겠네요.`;
  let keys = Object.keys(s.confirmed).filter(k => s.confirmed[k].length);
  if (!s.notice && keys.length >= 3 && (keys.includes('mood') || keys.includes('genre') || keys.includes('rhythm'))) {
    s.notice = true;
    msg += ' 이제 곡의 윤곽을 상상할 재료가 모였어요. 가사로 넘어가도, 더 탐색해도 좋아요.';
  } else {
    msg += ' ' + firstComment();
  }
  talk(msg);
}

function statusView() {
  let html = `<p class="muted">음표 어항은 확정한 음악 영역 수를 바탕으로 한 시각화입니다.</p><p><b>사연</b> ${esc(s.story || '아직 시작하지 않음')}</p>`;
  for (let [k, x] of Object.entries(s.confirmed)) {
    if (!x.length) continue;
    html += `<div class="historyitem"><div class="row"><b class="grow">${esc(bank[k]?.[1] || k)}</b><button class="small" onclick="editChoice('${k}')">수정</button></div><div class="chips">${x.map(v => `<span class="chip">${esc(choiceName(v))}</span>`).join('')}</div></div>`;
  }
  if (!vals().length) html += '<p>확정된 음악 요소가 아직 없어요.</p>';
  modal('나의 음악 · 창작 현황', html);
}

function editChoice(k) {
  closeModal();
  s.stage = 0;
  s.question = k;
  s.pending = [...s.confirmed[k]];
  s.direct = '';
  s.extra[k] = true;
  render();
  talk('기존 선택을 유지한 상태에서 다시 탐색할 수 있어요.', false);
}

function historyView() {
  modal('대화 기록', s.history.map(h => `<div class="historyitem"><div class="eyebrow">${esc(h.role)}</div><p>${esc(h.text)}</p></div>`).join('') || '<p>아직 대화 기록이 없어요.</p>');
}

function newWork() {
  confirmBox('새 창작을 시작할까요?', '현재 창작 기록을 초기화하고 처음부터 시작합니다.', () => {
    s = fresh();
    clearInterval(timer);
    render();
  }, '새로 시작');
}

async function go(stage) {
  if (!s.started) return;
  if (stage === 1 && s.method === 'none') return;
  if (stage === 2 && !s.confirmedLyrics && s.method !== 'none') {
    toast('먼저 가사를 확정해 주세요.');
    return;
  }
  if (stage === 3 && !s.result) return;
  s.stage = stage;
  render();
  if (stage === 1 && !s.lyrics && s.method === 'ai') {
    await generateLyricsWithAI();
    return;
  }
  talk([
    '이전에 선택한 음악 재료를 유지하면서 더 탐색할 수 있어요.',
    '현재 가사를 직접 수정하거나 AI로 다듬어 보세요.',
    '가사의 흐름을 따라 연출을 추가해 볼까요?',
    '확정한 내용을 바탕으로 정리한 최종 Suno 프롬프트입니다.'
  ][stage], false);
}

function fallbackLyrics() {
  let story = s.story.trim().replace(/[\r\n]+/g, ' ').slice(0, 70);
  if (/급|속도|박자/.test(story)) {
    return `[Verse 1]\n마음은 벌써 저만치 앞서가는데\n발끝은 아직 오늘에 머물러\n창밖의 시간은 바쁘게 흐르고\n나는 작은 걸음들을 세어 봐\n\n[Pre-Chorus]\n빨리 닿고 싶은 마음과\n천천히 지나가는 하루\n그 사이 잠깐 숨을 고르면\n내 박자가 들려와\n\n[Chorus]\n마음은 급한데 속도는 안 나와\n마음에 드는 장면은 아직 멀리 있어\n조금 더 빨리 만나고 싶은데\n늦어지는 나를 다그치진 않을래\n\n[Outro]\n아직 멀어 보여도\n나는 오늘을 지나가`;
  }
  return `[Verse 1]\n${story}\n오늘의 마음을 가만히 안고\n흘러가는 시간 사이에\n나만의 소리를 찾아가\n\n[Pre-Chorus]\n작은 순간들이 모여\n잊지 못할 빛이 되어\n\n[Chorus]\n오늘의 이야기를 노래해\n내 마음이 닿는 곳까지\n어떤 길이 기다리더라도\n나의 속도로 걸어갈래\n\n[Bridge]\n잠시 멈춰 숨을 고르고\n다시 나의 소리를 들어\n\n[Outro]\n오늘의 나를 기억해`;
}

async function generateLyricsWithAI() {
  if (aiBusy) return;
  talk('✦ 사연과 선택한 음악 분위기를 바탕으로 AI가 가사 초안을 짓고 있어요...', false);
  const generated = await callAI(
    '당신은 섬세한 감성을 지닌 한국어 작사가입니다. 사용자의 사연과 선택된 음악 스타일에 어울리는 한국어 노래 가사를 작성하세요. 반드시 [Verse 1], [Pre-Chorus], [Chorus], [Bridge], [Outro] 같은 구조 태그를 포함하고, 부연 설명 없이 오직 가사 본문만 출력하세요.',
    `사연: "${s.story}"\n선택된 음악 요소: ${getMusicContextSummary()}`,
    fallbackLyrics
  );
  s.lyrics = generated;
  s.result = null;
  render();
  talk('사연과 음악 재료를 담아 AI가 가사 초안을 완성했어요. 직접 고치거나 하단 채팅으로 수정을 요청해 보세요.');
}

async function toLyrics() {
  if (s.method === 'none') {
    if (!s.sections.length) {
      s.sections = [
        { name: 'Intro', text: '', cuts: [], cues: [] },
        { name: 'Main', text: '', cuts: [], cues: [] },
        { name: 'Outro', text: '', cuts: [], cues: [] }
      ];
    }
    s.stage = 2;
    render();
    talk('가사 없이 구간별 음악 연출을 설계해 볼까요?');
    return;
  }
  s.stage = 1;
  render();
  if (!s.lyrics && s.method === 'ai') {
    await generateLyricsWithAI();
  } else {
    talk(s.method === 'own'
      ? '준비한 가사를 직접 입력해 주세요. 입력 후 AI 다듬기나 자연어 수정도 가능해요.'
      : '작성 중인 가사를 이어서 편집할 수 있어요.');
  }
}

function lyricView() {
  $('main').innerHTML = `
    <div class="stage-title">
      <h2>나의 가사</h2>
      <div class="row" style="margin:0">
        <button class="small" onclick="generateLyricsWithAI()">✦ AI 새로 쓰기</button>
        <button class="small" onclick="changeMethod()">방식 변경</button>
      </div>
    </div>
    <p class="muted">직접 편집 가능 · 하단 채팅창으로 "후렴을 더 벅차게 바꿔줘"처럼 요청할 수 있어요</p>
    <textarea class="lyricbox" id="lyric" placeholder="가사를 작성해 주세요. [Verse 1], [Chorus] 등 구간명을 사용할 수 있어요." oninput="s.lyrics=this.value;s.result=null;tabs();save()">${esc(s.lyrics)}</textarea>
    <div class="notice">✦ 실시간 AI 작사 및 문맥 수정이 연결되어 있습니다.</div>
  `;
}

function changeMethod() {
  modal('가사 제작 방식', `<p>가사를 유지한 채 제작 방식만 변경할 수 있어요.</p>` +
    [['own', '직접 작성'], ['ai', 'AI 가사 생성 활용'], ['none', '가사 없는 음악']].map(([v, n]) =>
      `<button class="wide" style="margin:4px 0" onclick="setMethod('${v}')">${n}</button>`
    ).join('')
  );
}

async function setMethod(v) {
  s.method = v;
  closeModal();
  if (v === 'none') {
    s.sections = [];
    toLyrics();
  } else {
    render();
    if (!s.lyrics && v === 'ai') await generateLyricsWithAI();
  }
}

function pushPrevious() {
  s.previous.push(s.lyrics);
  if (s.previous.length > 15) s.previous.shift();
}

async function polishLyrics(instruction = '') {
  if (!s.lyrics.trim()) { toast('먼저 가사를 입력해 주세요.'); return; }
  if (aiBusy) return;
  pushPrevious();
  talk('✦ AI가 가사의 리듬감과 시적 표현을 다듬고 있어요...', false);

  const polished = await callAI(
    '당신은 한국어 작사 프로듀서입니다. 기존 가사의 [Verse 1], [Chorus] 등 구조 태그와 핵심 서사를 유지하면서, 노래로 불렀을 때 리듬감과 감정선이 살아나도록 자연스럽게 다듬어 주세요. 부연 설명 없이 오직 완성된 가사 본문만 출력하세요.',
    `원본 가사:\n${s.lyrics}\n\n사연: ${s.story}\n음악 요소: ${getMusicContextSummary()}\n${instruction ? `추가 수정 요청: ${instruction}` : '요청: 운율과 감정 전달력을 더욱 매끄럽고 세련되게 다듬어 주세요.'}`,
    () => s.lyrics.split('\n').map(l => l.trim().replace(/ {2,}/g, ' ').replace(/([!?])\1+/g, '$1')).join('\n').replace(/\n{3,}/g, '\n\n')
  );

  s.lyrics = polished;
  s.result = null;
  render();
  talk(instruction ? `요청하신 "${instruction}" 방향을 반영해 가사를 수정했어요.` : '노래의 리듬과 감정선이 더 잘 살도록 가사를 다듬었어요. 마음에 들지 않으면 [이전 초안]으로 되돌릴 수 있어요.');
}

function restoreLyrics() {
  if (!s.previous.length) { toast('복원할 이전 초안이 없어요.'); return; }
  s.lyrics = s.previous.pop();
  render();
  toast('이전 초안을 복원했어요');
}

function parseLyrics(t) {
  let rows = t.replace(/\r\n/g, '\n').split('\n'), list = [], cur = { name: 'Verse 1', lines: [] };
  for (let line of rows) {
    let m = line.match(/^\s*\[([^\]]+)\]\s*$/);
    if (m) {
      if (cur.lines.some(x => x.trim())) list.push(cur);
      cur = { name: m[1], lines: [] };
    } else {
      cur.lines.push(line);
    }
  }
  if (cur.lines.some(x => x.trim())) list.push(cur);
  return list.map(x => {
    let text = x.lines.join('\n').trim();
    let cuts = [];
    let lines = text.split('\n');
    if (lines.length >= 4) {
      let mid = Math.ceil(lines.length / 2);
      cuts = [lines.slice(0, mid).join('\n').length + 1];
    }
    return { name: x.name, text, cuts, cues: [] };
  });
}

function confirmLyrics() {
  if (!s.lyrics.trim()) { toast('가사를 입력해 주세요.'); return; }
  let apply = () => {
    if (s.lyrics !== s.confirmedLyrics || !s.sections.length) {
      s.sections = parseLyrics(s.lyrics);
      s.confirmedLyrics = s.lyrics;
      s.sec = 0;
      s.result = null;
    }
    s.stage = 2;
    render();
    talk('가사를 확정했어요. 의미가 이어지는 큰 덩어리부터 시작하고 원하는 곳에서 나누거나 연출을 넣어 보세요.');
  };
  if (s.sections.some(x => x.cues.length) && s.lyrics !== s.confirmedLyrics) {
    confirmBox('가사 변경 확인', '가사를 변경하면 기존 연출의 위치가 맞지 않을 수 있어요. 연출을 초기화하고 새 가사 기준으로 진행할까요?', apply, '새 가사 적용');
  } else {
    apply();
  }
}

function bounds(sec) {
  return [0, ...sec.cuts.filter(x => x > 0 && x < sec.text.length).sort((a, b) => a - b), sec.text.length];
}
function activeSec() { return s.sections[s.sec]; }

function arrangeView() {
  if (!s.sections.length) {
    s.sections = s.method === 'none'
      ? [{ name: 'Intro', text: '', cuts: [], cues: [] }, { name: 'Main', text: '', cuts: [], cues: [] }, { name: 'Outro', text: '', cuts: [], cues: [] }]
      : parseLyrics(s.confirmedLyrics || s.lyrics);
    s.sec = 0;
  }
  let sec = activeSec();
  if (!sec) { $('main').innerHTML = '<p>먼저 가사를 확정해 주세요.</p>'; return; }
  let b = bounds(sec), html = '';
  if (!sec.text) {
    html = boundary(0) + `<p class="muted" style="padding:16px 0">${esc(sec.name)} · 기악 구간</p>`;
  } else {
    for (let i = 0; i < b.length - 1; i++) {
      html += boundary(b[i]) + `<div class="phrase"><div class="words">${esc(sec.text.slice(b[i], b[i + 1]))}</div><button class="ghost" aria-label="프레이즈 편집" onclick="phraseMenu(${i})">⋮</button></div>`;
    }
    html += boundary(sec.text.length);
  }
  $('main').innerHTML = `
    <div class="sectionnav">
      <button aria-label="이전 구간" ${s.sec === 0 ? 'disabled' : ''} onclick="moveSection(-1)">‹</button>
      <button class="center" onclick="sectionMenu()"><strong>${esc(sec.name)} ▾</strong><span class="muted">${s.sec + 1} / ${s.sections.length} 구간</span></button>
      <button aria-label="다음 구간" ${s.sec === s.sections.length - 1 ? 'disabled' : ''} onclick="moveSection(1)">›</button>
    </div>
    <div class="arrlist">${html}</div>
    <p class="muted">＋를 눌러 연출 추가 · ⋮에서 나누기/합치기 · 위치와 범위 보존</p>
  `;
}

function boundary(pos) {
  let sec = activeSec(), arr = sec.cues.filter(c => c.pos === pos);
  return arr.length
    ? `<div class="cue"><span class="grow">♫ ${esc(arr.map(c => c.name).join(' · '))}</span><button onclick="cueDialog(${pos})">＋</button><button onclick="editCues(${pos})">⋮</button></div>`
    : `<button class="boundary" aria-label="연출 추가 ${pos}" onclick="cueDialog(${pos})"><b>＋</b></button>`;
}

function moveSection(n) { s.sec = Math.max(0, Math.min(s.sections.length - 1, s.sec + n)); render(); }
function sectionMenu() {
  modal('가사 구간 이동', s.sections.map((v, i) => `<button class="wide ${i === s.sec ? 'primary' : ''}" style="margin:4px 0" onclick="s.sec=${i};closeModal();render()">${i + 1}. ${esc(v.name)}</button>`).join(''));
}

function phraseMenu(i) {
  let sec = activeSec(), b = bounds(sec);
  modal('프레이즈 편집', `<p class="preview">${esc(sec.text.slice(b[i], b[i + 1]))}</p><button class="wide" onclick="splitDialog(${i})">나누기</button>${i < b.length - 2 ? `<button class="wide" style="margin-top:7px" onclick="mergeAt(${b[i + 1]})">아래 프레이즈와 합치기</button>` : ''}${i > 0 ? `<button class="wide" style="margin-top:7px" onclick="mergeAt(${b[i]})">위 프레이즈와 합치기</button>` : ''}`);
}

let cutDraft = [], splitRange = [];
function splitDialog(i) { let b = bounds(activeSec()); splitRange = [b[i], b[i + 1]]; cutDraft = []; showSplit(false); }
function showSplit(syllable) {
  let [a, z] = splitRange, text = activeSec().text.slice(a, z), points = [];
  for (let i = 1; i < text.length; i++) {
    if (syllable ? !/\s/.test(text[i - 1]) && !/\s/.test(text[i]) || /\s/.test(text[i - 1]) && !/\s/.test(text[i]) : /\s/.test(text[i - 1]) && !/\s/.test(text[i])) points.push(i);
  }
  let html = '', last = 0;
  for (let p of points) {
    html += esc(text.slice(last, p)) + `<button class="cut ${cutDraft.includes(a + p) ? 'on' : ''}" onclick="toggleCut(${a + p},${syllable})" aria-label="${a + p} 위치 나누기">┊</button>`;
    last = p;
  }
  html += esc(text.slice(last));
  let chunks = [a, ...cutDraft.sort((x, y) => x - y), z];
  modal('프레이즈 나누기', `<div class="row"><label class="grow"><input type="checkbox" ${syllable ? 'checked' : ''} onchange="showSplit(this.checked)"> 음절 단위</label><button class="small" onclick="cutDraft=[];showSplit(${syllable})">초기화</button></div><p class="muted">분리점 ┊을 선택하세요. 여러 위치를 한 번에 선택할 수 있습니다.</p><div class="cuttext">${html}</div><h3 style="margin-top:10px">미리보기</h3>${chunks.slice(0, -1).map((x, i) => `<div class="preview">${esc(activeSec().text.slice(x, chunks[i + 1]))}</div>`).join('')}<button class="primary wide" ${cutDraft.length ? '' : 'disabled'} onclick="applySplit()">${chunks.length - 1}개 프레이즈로 나누기</button>`);
}
function toggleCut(p, m) { cutDraft = cutDraft.includes(p) ? cutDraft.filter(x => x !== p) : [...cutDraft, p]; showSplit(m); }
function applySplit() { let sec = activeSec(); sec.cuts = [...new Set([...sec.cuts, ...cutDraft])].sort((a, b) => a - b); closeModal(); render(); }
function mergeAt(p) {
  let sec = activeSec();
  let apply = () => { sec.cuts = sec.cuts.filter(x => x !== p); closeModal(); render(); };
  if (sec.cues.some(c => c.pos === p)) {
    confirmBox('연출 위치 보존', '합쳐도 기존 연출의 원문 위치는 유지되며 해당 위치는 연출 표시용 경계로 남습니다.', () => { closeModal(); toast('연출이 있는 경계는 유지됩니다. 필요하면 연출을 삭제 후 합칠 수 있어요.'); }, '위치 유지');
  } else apply();
}

function cueDialog(pos) {
  modal('음악적 연출 추가', `
    <p class="muted">${esc(activeSec().name)} · 원문 위치 ${pos}</p>
    <div style="max-height:190px;overflow:auto;border:1px solid var(--line);padding:8px;border-radius:8px" id="cueChoices">
      ${cues.map((x, i) => `<label><input type="checkbox" value="${i}"> ${esc(choiceName(x))} <span class="muted">${esc(english(x))}</span></label>`).join('')}
    </div>
    <div style="margin-top:10px;padding:10px;background:#f8f6fc;border-radius:10px;border:1px solid #e6e0f2">
      <div class="eyebrow" style="margin-bottom:5px">연출 입력 · AI 기술 기법 변환</div>
      <input type="text" id="cueCustom" placeholder="예: 빗소리가 잦아들며 갑자기 웅장하게 터지는 느낌">
      <div class="row" style="margin-top:7px">
        <button type="button" class="small grow" onclick="applyCue(${pos}, false)">그대로 직접 입력</button>
        <button type="button" class="small primary grow" id="aiCueConvertBtn" onclick="convertCueWithAI(${pos})">✦ AI 기술적 연출 변환</button>
      </div>
      <div id="aiConvertedList" style="margin-top:6px"></div>
    </div>
    <label>적용 범위
      <select id="scope">
        <option value="instant">이 위치에서 순간적으로</option>
        <option value="next">다음 프레이즈</option>
        <option value="range">여러 프레이즈</option>
        <option value="section">현재 구간 전체</option>
      </select>
    </label>
    <label>여러 프레이즈 적용 시 개수 <input id="rangeN" type="number" min="1" max="20" value="2" style="width:70px"></label>
    <button class="primary wide" onclick="applyCue(${pos}, true)">선택한 연출 추가</button>
  `);
}

let convertedCueItems = [];

async function convertCueWithAI(pos) {
  const inputEl = $('cueCustom');
  const rawInput = inputEl ? inputEl.value.trim() : '';
  if (!rawInput) {
    toast('먼저 원하는 연출이나 느낌을 입력해 주세요.');
    inputEl?.focus();
    return;
  }
  if (aiBusy) return;

  const btn = $('aiCueConvertBtn');
  const listEl = $('aiConvertedList');
  if (btn) {
    btn.disabled = true;
    btn.textContent = '변환 중…';
  }
  if (listEl) {
    listEl.innerHTML = `<p class="muted" style="margin:4px 0"><span class="loading-spinner"></span>AI가 음악적·기술적 연출 기법으로 변환하고 있어요...</p>`;
  }

  const raw = await callAI(
    '당신은 현대 대중음악 편곡자이자 Suno AI 프롬프트 엔지니어입니다. 사용자가 일상적인 언어로 묘사한 연출 의도를 실제 작곡·편곡 및 Suno 메타태그에서 쓰이는 전문적이고 기술적인 음악 연출 기법(예: Sudden dynamic drop, Orchestral riser, Filtered synth sweep, A cappella breakdown, Sub-bass drop, Crescendo into full band 등) 3가지로 변환하세요. 반드시 한 줄에 하나씩 "한국어 기술기법명|English Technical Cue|어떤 음향적 효과를 내는지 한 줄 설명" 형식으로만 3줄 출력하세요. 번호나 부연 설명은 절대 쓰지 마세요.',
    `구간명: ${activeSec().name}\n가사 맥락: ${(activeSec().text || '기악 구간').slice(0, 150)}\n전체 음악 요소: ${getMusicContextSummary()}\n사용자 연출 묘사: "${rawInput}"`,
    () => `${rawInput} (다이내믹 강조)|Dynamic build-up and accent|입력하신 의도를 점진적 강조 기법으로 변환했습니다.`
  );

  if (btn) {
    btn.disabled = false;
    btn.textContent = '✦ AI 기술적 연출 변환';
  }

  convertedCueItems = raw
    .split('\n')
    .map(l => l.replace(/^[-*•\d.)\s]+/, '').trim())
    .filter(l => l.includes('|'))
    .slice(0, 3)
    .map(l => {
      const parts = l.split('|').map(p => p.trim());
      return `${parts[0]}|${parts[1] || parts[0]}|${parts[2] || 'AI가 변환한 기술적 연출 기법입니다.'}`;
    });

  if (!convertedCueItems.length) {
    convertedCueItems = [`${rawInput}|${rawInput}|입력하신 연출 표현입니다.`];
  }

  if (listEl) {
    listEl.innerHTML = `<div style="border-top:1px dashed #d6cde8;padding-top:6px;margin-top:4px">` +
      convertedCueItems.map((x, idx) => `
        <label style="background:#fff;padding:6px 8px;border-radius:8px;border:1px solid #e6e0f2;margin:4px 0">
          <input type="checkbox" class="ai-converted-cue" value="${idx}" checked>
          <strong>${esc(choiceName(x))}</strong> <span class="muted">${esc(english(x))}</span>
          <div class="muted" style="margin-left:22px">${esc(description(x))}</div>
        </label>
      `).join('') + `</div>`;
  }
  toast('✦ AI가 기술적 연출 기법으로 변환했어요! 원하는 항목을 골라 추가하세요.');
}

function applyCue(pos, includeChecked = true) {
  let items = [];
  if (includeChecked) {
    items.push(...[...document.querySelectorAll('#cueChoices input:checked')].map(x => cues[Number(x.value)]));
    items.push(...[...document.querySelectorAll('.ai-converted-cue:checked')].map(x => convertedCueItems[Number(x.value)]).filter(Boolean));
  }
  let custom = $('cueCustom')?.value.trim() || '';
  if (!includeChecked) {
    if (!custom) {
      toast('직접 입력할 연출 내용을 적어주세요.');
      $('cueCustom')?.focus();
      return;
    }
    items.push(custom + '|' + custom);
  } else if (custom && !document.querySelectorAll('.ai-converted-cue:checked').length) {
    items.push(custom + '|' + custom);
  }

  if (!items.length) { toast('연출을 선택하거나 입력해 주세요.'); return; }
  let sec = activeSec(), scope = $('scope').value, n = Math.max(1, Number($('rangeN').value) || 1);
  for (let x of items) {
    sec.cues.push({
      id: Date.now() + '-' + Math.random().toString(36).slice(2),
      pos: scope === 'section' ? 0 : pos,
      name: choiceName(x),
      en: english(x),
      scope,
      n
    });
  }
  convertedCueItems = [];
  closeModal();
  s.result = null;
  render();
  toast(`연출 ${items.length}개를 추가했어요`);
}

function editCues(pos) {
  let sec = activeSec();
  modal('적용된 연출', sec.cues.filter(c => c.pos === pos).map(c => `<div class="listrow"><div class="grow">${esc(c.name)}<div class="muted">${esc(scopeName(c))}</div></div><button class="small" onclick="editCue('${c.id}')">수정</button><button class="small danger" onclick="deleteCue('${c.id}',${pos})">삭제</button></div>`).join('') + `<button class="wide" style="margin-top:8px" onclick="cueDialog(${pos})">추가</button>`);
}

function scopeName(c) { return { instant: '순간', next: '다음 프레이즈', range: `${c.n}개 프레이즈`, section: '구간 전체' }[c.scope]; }

function editCue(id) {
  let c = activeSec().cues.find(c => c.id === id);
  modal('연출 수정', `<label>연출명<input id="editName" type="text" value="${esc(c.name)}"></label><label>프롬프트 표현<input id="editEn" type="text" value="${esc(c.en)}"></label><label>적용 범위<select id="editScope">${[['instant', '순간'], ['next', '다음 프레이즈'], ['range', '여러 프레이즈'], ['section', '구간 전체']].map(([v, n]) => `<option value="${v}" ${v === c.scope ? 'selected' : ''}>${n}</option>`).join('')}</select></label><label>프레이즈 개수<input id="editN" type="number" min="1" max="20" value="${c.n || 2}"></label><button class="primary wide" id="editSave">저장</button>`);
  $('editSave').onclick = () => {
    c.name = $('editName').value.trim() || c.name;
    c.en = $('editEn').value.trim() || c.en;
    c.scope = $('editScope').value;
    c.n = +($('editN').value) || 1;
    if (c.scope === 'section') c.pos = 0;
    closeModal();
    s.result = null;
    render();
  };
}

function deleteCue(id, pos) {
  activeSec().cues = activeSec().cues.filter(c => c.id !== id);
  s.result = null;
  closeModal();
  render();
}

let aiCueCache = [];
async function recommendCue() {
  if (aiBusy) return;
  let sec = activeSec(), b = bounds(sec), positions = b.slice(0, -1);
  modal('✦ AI 구간 맞춤 연출 추천', `<p><span class="loading-spinner"></span><b>${esc(sec.name)}</b> 구간의 가사와 음악 재료를 AI가 분석하고 있어요...</p>`);

  const raw = await callAI(
    '당신은 Suno AI 프롬프트 및 편곡 전문가입니다. 주어진 노래 구간 이름, 가사, 전체 음악 요소를 보고 이 구간에 가장 어울리는 음악적 연출(다이내믹, 악기 진입, 보컬 창법 등) 3가지를 추천하세요. 반드시 한 줄에 하나씩 "한국어연출명|English Suno Tag|추천 이유 한 줄" 형식으로만 3줄 출력하세요.',
    `구간명: ${sec.name}\n가사:\n${sec.text || '(기악 구간)'}\n선택된 음악 요소: ${getMusicContextSummary()}`,
    () => [cues[0], cues[2], cues[3]].join('\n')
  );

  const parsed = raw.split('\n').map(l => l.trim()).filter(l => l.includes('|')).slice(0, 3).map(l => {
    const parts = l.split('|').map(p => p.trim());
    return `${parts[0]}|${parts[1] || parts[0]}|${parts[2] || '이 구간의 흐름을 살려주는 연출입니다.'}`;
  });
  aiCueCache = parsed.length ? parsed : [cues[0], cues[2], cues[3]];

  modal('✦ AI 구간 맞춤 연출 추천', `<p class="muted"><b>${esc(sec.name)}</b> 구간을 분석한 AI 추천입니다. 원하는 연출을 채택해 보세요.</p>` +
    aiCueCache.map((x, i) => `<div class="listrow"><div class="grow"><b>${esc(choiceName(x))}</b> <span class="muted">${esc(english(x))}</span><div class="muted">${esc(description(x))}</div></div><button class="small primary" onclick="adoptCue(${i},${positions[Math.min(i, positions.length - 1)] || 0},this)">채택</button></div>`).join('')
  );
}

function adoptCue(i, pos, btn) {
  let x = aiCueCache[i] || cues[i];
  activeSec().cues.push({ id: Date.now() + '-' + i, pos, name: choiceName(x), en: english(x), scope: 'instant', n: 1 });
  s.result = null;
  save();
  btn.disabled = true;
  btn.textContent = '채택됨';
  toast('해당 위치에 반영했어요');
  arrangeView();
}

function cueOverview() {
  modal('전체 연출 현황', s.sections.map((v, i) => `<div class="historyitem"><div class="row"><b class="grow">${esc(v.name)}</b><button class="small" onclick="s.sec=${i};closeModal();render()">이동</button></div>${v.cues.map(c => `<p>${esc(c.name)} · ${esc(scopeName(c))} · 위치 ${c.pos}</p>`).join('') || '<p class="muted">연출 없음</p>'}</div>`).join(''));
}

function finishConfirm() {
  confirmBox('AI와 함께 프롬프트를 완성할까요?', '확정한 음악 요소와 가사·연출을 바탕으로 AI가 곡 제목과 최적화된 Suno 스타일 태그를 조합합니다.', makeResult, 'AI로 프롬프트 완성');
}

function assemble(sec) {
  let positions = [...new Set(sec.cues.map(c => c.pos))].sort((a, b) => a - b), t = '', last = 0;
  for (let p of positions) {
    t += sec.text.slice(last, p);
    if (t && !t.endsWith('\n')) t += '\n';
    for (let c of sec.cues.filter(x => x.pos === p)) {
      let sc = { instant: 'briefly here', next: 'next phrase', range: `next ${c.n} phrases`, section: 'throughout this section' }[c.scope];
      t += `[${c.en} — ${sc}]\n`;
    }
    last = p;
  }
  t += sec.text.slice(last);
  return `[${sec.name}]\n${t}`.trimEnd();
}

async function makeResult() {
  if (aiBusy) return;
  if (s.method !== 'none' && (!s.confirmedLyrics || s.lyrics !== s.confirmedLyrics)) {
    if (!s.lyrics.trim()) {
      await generateLyricsWithAI();
    }
    if (s.sections.some(v => v.cues.length) && s.lyrics !== s.confirmedLyrics) {
      toast('변경한 가사를 먼저 확정해 주세요.');
      go(1);
      return;
    }
    s.confirmedLyrics = s.lyrics;
    s.sections = parseLyrics(s.lyrics);
    s.sec = 0;
  }
  if (s.method === 'none' && !s.sections.length) {
    s.sections = [{ name: 'Intro', text: '', cuts: [], cues: [] }, { name: 'Main', text: '', cuts: [], cues: [] }, { name: 'Outro', text: '', cuts: [], cues: [] }];
  }

  talk('✦ AI가 곡 제목과 Suno 최적화 스타일 프롬프트를 정교하게 조합하고 있어요...', false);

  let baseStyle = vals().map(english);
  if (!s.confirmed.genre?.length) baseStyle.unshift('Expressive acoustic pop');
  if (s.method === 'none') baseStyle.push('Instrumental, no vocals');

  const aiMeta = await callAI(
    '당신은 Suno AI 프롬프트 엔지니어입니다. 사용자의 사연, 가사, 선택된 음악 요소를 바탕으로 1) 한국어 곡 제목, 2) 영문 Suno Styles 태그(쉼표로 구분된 간결한 음악적 묘사)를 생성하세요. 반드시 아래 2줄 형식으로만 응답하세요:\nTITLE: 곡제목\nSTYLES: 영문 스타일 태그들',
    `사연: ${s.story}\n기본 선택 영문 태그: ${baseStyle.join(', ')}\n가사 요약:\n${(s.confirmedLyrics || '').slice(0, 400)}`,
    () => `TITLE: ${/급|속도|박자/.test(s.story) ? '내 박자가 들려와' : s.story.replace(/[.!?。]/g, '').slice(0, 24) || '오늘의 노래'}\nSTYLES: ${baseStyle.join(', ')}`
  );

  let finalTitle = s.title;
  let finalStyles = baseStyle.join(', ');
  const tMatch = aiMeta.match(/TITLE:\s*(.+)/i);
  const sMatch = aiMeta.match(/STYLES:\s*(.+)/i);
  if (!finalTitle && tMatch) finalTitle = tMatch[1].trim().replace(/^["']|["']$/g, '');
  if (!finalTitle) finalTitle = s.story.replace(/[.!?。]/g, '').slice(0, 24) || '오늘의 노래';
  if (sMatch && sMatch[1].trim()) finalStyles = sMatch[1].trim();

  s.title = finalTitle;
  s.result = {
    Title: s.title,
    Styles: finalStyles,
    Lyrics: s.sections.map(assemble).join('\n\n'),
    'Exclude Styles': s.excludes
  };
  s.stage = 3;
  render();
  talk('선택하신 음악 재료와 확정 가사, 연출 위치를 AI가 정교하게 조합해 Suno 프롬프트를 완성했어요!');
}

function resultView() {
  $('main').classList.add('scroll');
  $('main').innerHTML = `
    <div class="stage-title"><h2>완성 프롬프트</h2><span class="eyebrow">SUNO AI READY</span></div>
    <p class="muted">각 항목을 복사해 Suno Custom Mode에 바로 붙여넣을 수 있어요.</p>
    ${Object.entries(s.result || {}).map(([k, v], i) => `
      <section class="result">
        <div class="rh">
          <strong>${esc(k)}</strong>
          <div class="row">
            ${k === 'Exclude Styles' || k === 'Title' || k === 'Styles' ? `<button class="small" onclick="editResult(${i})">편집</button>` : ''}
            <button class="small" onclick="copyResult(${i})">복사</button>
          </div>
        </div>
        <pre>${esc(v || '지정한 제외 스타일 없음')}</pre>
      </section>
    `).join('')}
    <p class="footer-note">원문 줄바꿈과 메타태그는 복사값에 그대로 유지됩니다.</p>
  `;
}

async function copyResult(i) {
  let v = Object.values(s.result)[i] ?? '';
  try {
    await navigator.clipboard.writeText(v);
  } catch (e) {
    let t = document.createElement('textarea');
    t.value = v;
    document.body.appendChild(t);
    t.select();
    let ok = document.execCommand('copy');
    t.remove();
    if (!ok) {
      modal('직접 복사', `<textarea rows="8" onclick="this.select()">${esc(v)}</textarea>`);
      return;
    }
  }
  toast(v ? '복사했어요' : '빈 제외 스타일 값을 복사했어요');
}

function editResult(i) {
  let k = Object.keys(s.result)[i];
  modal(k + ' 편집', `<textarea id="resultEdit" rows="3">${esc(s.result[k])}</textarea><button class="primary wide" style="margin-top:8px" id="resultSave">저장</button>`);
  $('resultSave').onclick = () => {
    s.result[k] = $('resultEdit').value;
    if (k === 'Title') s.title = s.result[k];
    if (k === 'Exclude Styles') s.excludes = s.result[k];
    closeModal();
    render();
  };
}

async function chatSend(e) {
  e.preventDefault();
  let t = $('chat').value.trim();
  if (!t || aiBusy) return;
  $('chat').value = '';
  record('나', t);

  if (/현황|점검/.test(t)) { statusView(); return; }
  if (/자유\s*탐색|탐색.*돌아/.test(t)) { go(0); return; }
  if (/가사.*(이동|단계|만들기)/.test(t) && s.stage !== 1) { toLyrics(); return; }

  // 단계별 실시간 AI 디렉팅 처리
  if (s.stage === 1) {
    await polishLyrics(t);
    return;
  }

  if (s.stage === 0) {
    const qKey = s.question;
    const b = bank[qKey];
    if (!s.aiChoices) s.aiChoices = {};
    if (!s.aiChoices[qKey]) s.aiChoices[qKey] = [];

    talk('✦ 말씀해주신 내용을 바탕으로 위 리스트에 추가할 맞춤 선택지를 찾고 있어요...', false);

    const existingNames = options().map(choiceName).join(', ');
    const raw = await callAI(
      '당신은 AI 작곡 조력자입니다. 사용자가 자유 탐색 단계의 채팅창에서 말한 음악적 방향, 장르, 분위기, 악기 등의 요청을 해석하여 현재 탐색 중인 카테고리에 바로 추가할 수 있는 구체적인 선택지 3~4개를 생성하세요. 반드시 한 줄에 하나씩 "한국어명칭|English Music Term|이 요청에 어울리는 음악적 설명" 형식으로 출력하고, 마지막 줄에는 사용자에게 건네는 따뜻한 조력자 코멘트를 "MSG: 코멘트 내용" 형식으로 1줄만 추가하세요.',
      `현재 탐색 카테고리: ${b?.[1] || '자유 탐색'} (${b?.[0] || ''})\n사용자 채팅 요청: "${t}"\n사연: "${s.story}"\n누적 선택된 음악 재료: ${getMusicContextSummary()}\n이미 표시된 선택지(제외할 것): ${existingNames}`,
      () => `${t}|${t}|채팅으로 요청하신 음악적 요소입니다.\nMSG: 말씀해주신 "${t}" 느낌을 위 선택 리스트에 추가했어요!`
    );

    const lines = raw.split('\n').map(l => l.trim()).filter(Boolean);
    let replyMsg = '';
    const newItems = [];

    for (const line of lines) {
      if (/^MSG\s*:/i.test(line)) {
        replyMsg = line.replace(/^MSG\s*:/i, '').trim();
        continue;
      }
      const cleaned = line.replace(/^[-*•\d.)\s]+/, '').trim();
      const parts = cleaned.split('|').map(p => p.trim());
      if (parts.length >= 2 && parts[0] && parts[1]) {
        const formatted = `${parts[0]}|${parts[1]}|${parts[2] || '채팅 요청을 바탕으로 AI가 추천한 요소입니다.'}`;
        if (!options().some(ex => choiceName(ex) === parts[0])) {
          newItems.push(formatted);
        }
      }
    }

    if (newItems.length > 0) {
      s.aiChoices[qKey] = [...s.aiChoices[qKey], ...newItems];
      // 추천된 항목 중 첫 번째 항목은 바로 선택(체크) 상태로 반영하여 편리하게 사용 가능
      if (!s.pending.includes(newItems[0])) {
        s.pending.push(newItems[0]);
      }
      drawChoices();
      const listEl = $('choices');
      if (listEl) listEl.scrollTop = 0;
      save();
      toast(`✦ 리스트에 맞춤 추천 ${newItems.length}개가 추가되었어요!`);
    } else {
      s.direct = [s.direct, t].filter(Boolean).join(', ');
      render();
    }

    talk(replyMsg || `말씀해주신 "${t}" 방향에 맞춰 위 리스트의 [✦ AI 맞춤 추천] 영역에 새로운 선택지 ${newItems.length}개를 추가해 두었어요. 마음에 드는 항목을 더 골라보세요!`);
    return;
  }

  if (s.stage === 2) {
    talk('✦ 말씀해주신 연출 아이디어를 분석하고 있어요...', false);
    const cueAdvice = await callAI(
      '당신은 음악 편곡 연출가입니다. 사용자가 원하는 연출 요청을 듣고, Suno에서 쓸 수 있는 영문 연출 태그 1개와 적용 팁을 2문장 이내의 친절한 한국어로 안내해 주세요.',
      `현재 구간: ${activeSec()?.name || '전체'}\n사용자 연출 요청: ${t}`,
      () => `요청하신 "${t}" 연출은 구간 경계의 ＋ 버튼을 눌러 직접 입력란에 적으시면 프롬프트에 메타태그로 삽입됩니다.`
    );
    talk(cueAdvice);
    return;
  }

  // 최종 결과 단계(stage 3) 자유 대화
  talk('✦ 요청하신 내용을 바탕으로 조언을 정리하고 있어요...', false);
  const reply = await callAI(
    '당신은 다정한 AI 작곡 파트너입니다. 완성된 Suno 프롬프트를 보고 사용자가 건넨 피드백이나 질문에 2~3문장의 친절한 한국어로 답해주세요.',
    `사연: ${s.story}\n완성 프롬프트 스타일: ${s.result?.Styles || ''}\n사용자 메시지: ${t}`,
    () => '상단 탭을 눌러 음악 탐색, 가사, 연출 단계로 언제든 돌아가 수정한 뒤 다시 프롬프트를 생성할 수 있어요!'
  );
  talk(reply);
}

document.addEventListener('keydown', e => { if (e.key === 'Escape') closeModal(); });
updateAiBadge();
updateDriveBadge();
render();
if (s.started) {
  fullSpeech = s.history.filter(h => h.role.startsWith('조력자')).at(-1)?.text || '이어서 나만의 음악을 만들어 봐요.';
  $('speech').textContent = fullSpeech;
}
