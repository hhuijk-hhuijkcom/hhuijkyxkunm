const fs = require('fs');
const path = require('path');
const https = require('https');
let SteamUser;
try {
  SteamUser = require('steam-user');
} catch (e) {
  console.error('❌ 缺少 steam-user 模块');
  console.error('错误:', e.message);
  process.exit(1);
}
process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';
// lua 目录轮转：每个目录最多 1000 个 lua 文件，满了依次写入 lua1、lua2、lua3、lua4
const LUA_DIRS = ['lua', 'lua1', 'lua2', 'lua3', 'lua4'].map(d => path.join(__dirname, d));
const MAX_LUA_PER_DIR = 1000;
const APPIDS_FILE = path.join(__dirname, 'appids.txt');
const PAID_NO_KEY_FILE = path.join(__dirname, 'paid_no_key_ids.txt');
const FAILED_FILE = path.join(__dirname, 'failed_ids.txt');
const DEPOT_KEYS_FILE = path.join(__dirname, 'depotkeys.json');
const ACCESS_TOKENS_FILE = path.join(__dirname, 'appaccesstokens.json');
const PROGRESS_FILE = path.join(__dirname, 'progress.txt');
const STATS_FILE = path.join(__dirname, 'stats.json');
const BATCH_SIZE = parseInt(process.env.BATCH_SIZE || '50');
const FORCE_REGEN = process.env.FORCE_REGEN === 'true';
// 工作流“替换（覆盖）”选项：已存在同名 lua 时重新生成并覆盖，而不是跳过
const REPLACE_EXISTING = process.env.REPLACE_EXISTING === 'true' || FORCE_REGEN;
const MODE = process.env.MODE || 'all';
const SINGLE_APPID = process.env.SINGLE_APPID;
const BATCH_APPIDS = process.env.BATCH_APPIDS;
const IS_BATCH_OR_SINGLE = !!(SINGLE_APPID || BATCH_APPIDS);
// 读取数据文件
const depotKeys = JSON.parse(fs.readFileSync(DEPOT_KEYS_FILE, 'utf-8'));
const accessTokens = fs.existsSync(ACCESS_TOKENS_FILE)
  ? JSON.parse(fs.readFileSync(ACCESS_TOKENS_FILE, 'utf-8'))
  : {};
LUA_DIRS.forEach(dir => fs.mkdirSync(dir, { recursive: true }));

function countLuaFiles(dir) {
  try {
    return fs.readdirSync(dir).filter(f => f.toLowerCase().endsWith('.lua')).length;
  } catch (_) {
    return 0;
  }
}
// 在所有 lua 目录中查找同名 lua 文件（lua → lua1 → ... → lua4）
function findExistingLua(appId) {
  for (const dir of LUA_DIRS) {
    const p = path.join(dir, `${appId}.lua`);
    if (fs.existsSync(p)) return p;
  }
  return null;
}
let allLuaDirsFullWarned = false;
// 选择写入目录：第一个未满 1000 个 lua 文件的目录
function pickLuaDir() {
  for (let i = 0; i < LUA_DIRS.length - 1; i++) {
    if (countLuaFiles(LUA_DIRS[i]) < MAX_LUA_PER_DIR) return LUA_DIRS[i];
  }
  const last = LUA_DIRS[LUA_DIRS.length - 1];
  if (countLuaFiles(last) >= MAX_LUA_PER_DIR && !allLuaDirsFullWarned) {
    allLuaDirsFullWarned = true;
    console.log(`  ⚠️ 所有 lua 目录都已达到 ${MAX_LUA_PER_DIR} 个文件，继续写入 ${path.basename(last)}`);
  }
  return last;
}
// 根据模式选择 AppID 列表
let allAppIds = [];
let currentListFile = '';
if (SINGLE_APPID) {
  currentListFile = 'single';
  allAppIds = [String(SINGLE_APPID).trim()];
} else if (BATCH_APPIDS) {
  currentListFile = 'batch';
  allAppIds = String(BATCH_APPIDS)
    .split(/[,;\s\n\r]+/)
    .map(s => s.trim())
    .filter(s => s && /^\d+$/.test(s));
} else if (MODE === 'paid_no_key') {
  currentListFile = PAID_NO_KEY_FILE;
  if (fs.existsSync(PAID_NO_KEY_FILE)) {
    allAppIds = fs.readFileSync(PAID_NO_KEY_FILE, 'utf-8')
      .split('\n').map(l => l.trim()).filter(l => l && !l.startsWith('#'));
  }
} else if (MODE === 'failed') {
  currentListFile = FAILED_FILE;
  if (fs.existsSync(FAILED_FILE)) {
    allAppIds = fs.readFileSync(FAILED_FILE, 'utf-8')
      .split('\n').map(l => l.trim()).filter(l => l && !l.startsWith('#'));
  }
} else {
  currentListFile = APPIDS_FILE;
  allAppIds = fs.readFileSync(APPIDS_FILE, 'utf-8')
    .split('\n').map(l => l.trim()).filter(l => l && !l.startsWith('#'));
}
// 读取进度
let startIndex = parseInt(process.env.START_FROM || '0');
const progressKey = `progress_${MODE}`;
if (!IS_BATCH_OR_SINGLE && startIndex === 0 && fs.existsSync(path.join(__dirname, progressKey + '.txt'))) {
  const progress = parseInt(fs.readFileSync(path.join(__dirname, progressKey + '.txt'), 'utf-8').trim());
  if (!isNaN(progress) && progress > 0) {
    startIndex = progress;
    console.log(`📋 从进度文件恢复，从第 ${startIndex} 个开始`);
  }
}
let paidNoKeyIds = [];
if (fs.existsSync(PAID_NO_KEY_FILE)) {
  paidNoKeyIds = fs.readFileSync(PAID_NO_KEY_FILE, 'utf-8')
    .split('\n').map(l => l.trim()).filter(Boolean);
}
let failedIds = [];
if (fs.existsSync(FAILED_FILE)) {
  failedIds = fs.readFileSync(FAILED_FILE, 'utf-8')
    .split('\n').map(l => l.trim()).filter(Boolean);
}
let stats = {
  total: 0, success: 0, skipped: 0, failed: 0, noKey: 0, freeGame: 0,
  gotKeyNow: 0, stillNoKey: 0,
  mode: IS_BATCH_OR_SINGLE ? (SINGLE_APPID ? 'single' : 'batch') : MODE,
  startTime: new Date().toISOString(),
};
// Steam 客户端
const steamClient = new SteamUser({ enablePicsCache: false, autoRelogin: false });
let steamReady = false;
let steamLogonPromise = null;
function loginSteam() {
  if (steamReady) return Promise.resolve();
  if (steamLogonPromise) return steamLogonPromise;
  steamLogonPromise = new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error('Steam 登录超时')), 30000);
    steamClient.once('loggedOn', () => {
      clearTimeout(timeout);
      steamReady = true;
      console.log('✅ Steam 匿名登录成功');
      resolve();
    });
    steamClient.once('error', (err) => {
      clearTimeout(timeout);
      reject(err);
    });
    steamClient.logOn({ anonymous: true });
  });
  return steamLogonPromise;
}

// ========== 改动1：调两次 product info，合并去重（depot 列表 + listofdlc） ==========
async function getProductInfoFromSteam(appId) {
  if (!steamReady) {
    throw new Error('Steam 未登录成功（匿名登录失败或超时），无法获取 depot 信息');
  }
  const oneShot = () => new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error('depot 超时')), 20000);
    steamClient.getProductInfo([appId], [], false, (err, apps) => {
      clearTimeout(timeout);
      if (err) { reject(err); return; }
      const app = apps && apps[appId];
      if (!app || !app.appinfo) {
        reject(new Error(`Steam 未返回 AppID ${appId} 的 product info`));
        return;
      }
      const appinfo = app.appinfo;
      const depots = appinfo.depots;
      const depotIds = depots ? Object.keys(depots).filter(k => !isNaN(k)).map(Number).sort((a, b) => a - b) : [];
      // appinfo.extended.listofdlc 是 Steam 官方完整 DLC 列表（包含商店已下架的 DLC），比 Store API 的 dlc 字段更全
      const rawList = appinfo.extended && appinfo.extended.listofdlc;
      const listOfDlc = rawList
        ? String(rawList).split(',').map(s => s.trim()).filter(s => /^\d+$/.test(s)).map(Number)
        : [];
      resolve({ depotIds, listOfDlc });
    });
  });
  const a = await oneShot();
  await new Promise(r => setTimeout(r, 800));
  const b = await oneShot();
  const merged = [...new Set([...a.depotIds, ...b.depotIds])].sort((x, y) => x - y);
  if (a.depotIds.length !== b.depotIds.length || merged.length !== a.depotIds.length) {
    console.log(`  🔄 depot 对比: 第1次=${a.depotIds.length} 第2次=${b.depotIds.length} 合并=${merged.length}`);
  }
  const listOfDlc = [...(a.listOfDlc.length > 0 ? a.listOfDlc : b.listOfDlc)];
  for (const id of [...a.listOfDlc, ...b.listOfDlc]) {
    if (!listOfDlc.includes(id)) listOfDlc.push(id);
  }
  return { depotIds: merged, listOfDlc };
}

async function getDepotIdsFromSteam(appId) {
  const info = await getProductInfoFromSteam(appId);
  return info.depotIds;
}

function httpRequest(hostname, urlPath, timeout = 10000) {
  return new Promise((resolve, reject) => {
    const req = https.request({
      hostname, path: urlPath, method: 'GET',
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
        'Cookie': 'wants_mature_content=1; lastagecheckage=1-0-1990; birthtime=0;',
      },
      rejectUnauthorized: false,
    }, (res) => {
      if ([301, 302, 307, 308].includes(res.statusCode) && res.headers.location) {
        const location = new URL(res.headers.location, `https://${hostname}`);
        httpRequest(location.hostname, location.pathname + location.search, timeout)
          .then(resolve).catch(reject);
        return;
      }
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => resolve(Buffer.concat(chunks).toString('utf-8')));
    });
    req.setTimeout(timeout, () => req.destroy(new Error('请求超时')));
    req.on('error', reject);
    req.end();
  });
}

// ========== 改动2：调两次 store API，DLC 列表合并去重 ==========
async function getAppInfo(appId) {
  const oneShot = async () => {
    try {
      const data = await httpRequest(
        'store.steampowered.com',
        `/api/appdetails?appids=${appId}&l=schinese&cc=hk`,
        10000
      );
      const json = JSON.parse(data);
      if (json[appId] && json[appId].success && json[appId].data) return json[appId].data;
    } catch (e) { /* 吞掉 */ }
    return null;
  };
  const a = await oneShot();
  await new Promise(r => setTimeout(r, 800));
  const b = await oneShot();

  if (!a && !b) return null;
  if (!a) return b;
  if (!b) return a;

  // 合并 dlc 列表（取并集，保留更长者的其他字段）
  const aDlcs = (a.dlc && Array.isArray(a.dlc)) ? a.dlc : [];
  const bDlcs = (b.dlc && Array.isArray(b.dlc)) ? b.dlc : [];
  const mergedDlcs = [...new Set([...aDlcs, ...bDlcs])];

  if (aDlcs.length !== bDlcs.length) {
    console.log(`  🔄 DLC 对比: 第1次=${aDlcs.length} 第2次=${bDlcs.length} 合并=${mergedDlcs.length}`);
  }

  // 选 DLC 多的那个 data 作为底，替换 dlc
  const base = aDlcs.length >= bDlcs.length ? a : b;
  base.dlc = mergedDlcs;
  return base;
}

// Steamworks 公共依赖仓（几乎所有游戏都会附带），不能算作游戏本体有密钥
const SHARED_DEPOT_IDS = new Set([
  228980, 228981, 228982, 228983, 228984, 228985, 228986, 228987, 228988, 228989,
  228990, 228991, 228992, 228993, 228994, 228995, 228996, 228997, 228998, 228999,
]);
function isSharedDepot(id) {
  return SHARED_DEPOT_IDS.has(Number(id));
}
// 解析主游戏本体仓库的密钥（排除公共依赖仓和 DLC 子仓库），供密钥判断使用；
// 注意：只有当 depotkeys 里主游戏 APPID 本身有密钥时才在“主游戏”行显示密钥，
// 主游戏本身无需密钥时（密钥只挂在仓库上）主游戏行不显示密钥。
function getBaseDepotsWithKey(depotIds, dlcDepotMap) {
  const dlcDepotIds = new Set();
  for (const dlcDepots of Object.values(dlcDepotMap || {})) {
    for (const did of dlcDepots) dlcDepotIds.add(Number(did));
  }
  return (depotIds || [])
    .map(Number)
    .filter(did => depotKeys[did] && !isSharedDepot(did) && !dlcDepotIds.has(did))
    .sort((a, b) => a - b);
}
function generateLuaContent(appId, depotIds, dlcList, dlcDepotMap) {
  const appIdNum = parseInt(appId);
  let lua = `--H-huijk\n`;
  lua += `--主游戏APPID: ${appId}\n`;
  if (depotKeys[appIdNum]) {
    lua += `addappid(${appIdNum},0,"${depotKeys[appIdNum]}") -- 主游戏\n`;
  } else {
    lua += `addappid(${appIdNum}) -- 主游戏\n`;
  }
  lua += '\n--depotsID\n';
  const writtenDepots = new Set();
  depotIds.forEach(did => {
    if (depotKeys[did]) {
      lua += `addappid(${did},0,"${depotKeys[did]}")\n`;
      writtenDepots.add(did);
    }
  });
  for (const [, dlcDepots] of Object.entries(dlcDepotMap)) {
    const dlcDepotNum = dlcDepots.map(Number);
    dlcDepotNum.forEach(did => {
      if (depotKeys[did] && !writtenDepots.has(did)) {
        lua += `addappid(${did},0,"${depotKeys[did]}")\n`;
        writtenDepots.add(did);
      }
    });
  }
  // DLC：按完整 DLC 列表写出 addappid(dlcId)，其仓库密钥已在上方 --depotsID 中写出；
  // 不再把无密钥的仓库（如平台/语言/空清单仓库）当成无仓库 DLC 写进 lua，避免 Steam 报错。
  const dlcIds = [];
  for (const rawId of dlcList || []) {
    const id = Number(rawId);
    if (!isNaN(id) && id > 0 && !dlcIds.includes(id)) dlcIds.push(id);
  }
  for (const rawId of Object.keys(dlcDepotMap || {})) {
    const id = Number(rawId);
    if (!isNaN(id) && id > 0 && !dlcIds.includes(id)) dlcIds.push(id);
  }
  const dlcLines = dlcIds.filter(id => !writtenDepots.has(id));
  if (dlcLines.length > 0) {
    lua += '\n--DLC\n';
    dlcLines.forEach(id => {
      lua += `addappid(${id})\n`;
    });
  }
  const tokenIds = [];
  for (const dlcId of dlcList) {
    if (accessTokens[dlcId]) tokenIds.push(dlcId);
  }
  if (accessTokens[appIdNum]) tokenIds.push(appIdNum);
  const allDepotIds = [...depotIds];
  for (const [, dlcDepots] of Object.entries(dlcDepotMap)) {
    allDepotIds.push(...dlcDepots.map(Number));
  }
  for (const did of allDepotIds) {
    if (accessTokens[did] && !tokenIds.includes(did)) {
      tokenIds.push(did);
    }
  }
  if (tokenIds.length > 0) {
    lua += '\n--Token\n';
    tokenIds.forEach(id => {
      lua += `addtoken(${id},"${accessTokens[id]}")\n`;
    });
  }
  return lua;
}

async function sendNotification(stats) {
  const webhook = process.env.WECOM_WEBHOOK;
  if (!webhook) return;
  let modeLabel;
  if (SINGLE_APPID) {
    modeLabel = `单个生成 (${SINGLE_APPID})`;
  } else if (BATCH_APPIDS) {
    modeLabel = `批量生成 (${stats.total} 个 AppID)`;
  } else {
    modeLabel = ({ all: '全量处理', paid_no_key: '付费无密钥', failed: '失败重试' }[MODE] || MODE);
  }
  const content = [
    '## 🤖 Lua批量生成完成',
    `> 仓库: hhuijkyxkunm`,
    `> 模式: ${modeLabel}`,
    `> 时间: ${new Date().toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' })}`,
    '',
    '### 统计',
    `> 总计: ${stats.total}`,
    `> ✅ 成功: ${stats.success}`,
    `> ⏭️ 跳过: ${stats.skipped}`,
    `> ❌ 失败: ${stats.failed}`,
    `> 🔑 无密钥: ${stats.noKey}`,
    `> 🆓 免费游戏: ${stats.freeGame}`,
  ];
  if (!IS_BATCH_OR_SINGLE && MODE === 'paid_no_key') {
    content.push(`> 🔓 已获得密钥并生成: ${stats.gotKeyNow}`);
    content.push(`> ⏳ 仍无密钥: ${stats.stillNoKey}`);
  }
  content.push('', `> [查看详情](https://github.com/hhuijk-hhuijkcom/hhuijkyxkunm/actions)`);
  try {
    const data = JSON.stringify({ msgtype: 'markdown', markdown: { content: content.join('\n') } });
    const url = new URL(webhook);
    const req = https.request({
      hostname: url.hostname, path: url.pathname + url.search, method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) },
    }, (res) => { let b=''; res.on('data',c=>b+=c); res.on('end',()=>console.log('通知已发送')); });
    req.on('error', (e) => console.log('通知发送失败:', e.message));
    req.write(data); req.end();
  } catch (e) { console.log('通知发送失败:', e.message); }
}

// 从已有 lua 里提取主游戏行上真实存在的密钥（忽略旧版兜底生成、带“密钥来自主仓库”注释的行）
function extractMainGameKeyFromLua(luaContent, appId) {
  if (!luaContent) return null;
  const lines = luaContent.split('\n');
  for (const line of lines) {
    const m = line.match(new RegExp(`addappid\\s*\\(\\s*${appId}\\s*,\\s*0\\s*,\\s*"([^"]+)"\\s*\\)`));
    if (m) {
      if (line.includes('密钥来自主仓库')) return null;
      return m[1];
    }
  }
  return null;
}

async function processAppId(appId) {
  const appIdNum = parseInt(appId);
  stats.total++;
  // 在所有 lua 目录里找已存在的同名文件
  const existingPath = findExistingLua(appId);
  const existingLabel = existingPath ? path.relative(__dirname, existingPath).replace(/\\/g, '/') : '';
  if (IS_BATCH_OR_SINGLE && existingPath && !REPLACE_EXISTING) {
    console.log(`  ⏭️ 已存在 ${existingLabel}，跳过（如需重新生成请把工作流模式选为“替换（覆盖）”或设置 FORCE_REGEN=true）`);
    stats.skipped++;
    return;
  }
  // 保护：现有 lua 主游戏行带真实密钥（说明主游戏需要密钥），而当前 depotkeys 缺少该主游戏密钥时，
  // 不要重新生成缺少主游戏密钥的 lua，否则 Steam 会提示加密 lua 无效。
  if (existingPath && !depotKeys[appIdNum]) {
    let oldContent = '';
    try { oldContent = fs.readFileSync(existingPath, 'utf-8'); } catch (_) {}
    const oldMainKey = extractMainGameKeyFromLua(oldContent, appId);
    if (oldMainKey) {
      console.log(`  ⛔ ${existingLabel} 主游戏行带密钥，但仓库 depotkeys 缺少 ${appId} 的主游戏密钥，生成会变成无效 lua，本次不生成/不覆盖`);
      stats.skipped++;
      return;
    }
  }
  if (existingPath) {
    console.log(`  ♻️ 已存在 ${existingLabel}，按“替换（覆盖）”模式重新生成并比对差异`);
  }
  // 写 lua：已存在则原地比对覆盖（有差异才写），不存在则写入未满 1000 个的目录
  const writeLua = (luaContent, depotCount, dlcCount) => {
    const luaPath = existingPath || path.join(pickLuaDir(), `${appId}.lua`);
    if (existingPath) {
      let oldContent = '';
      try { oldContent = fs.readFileSync(existingPath, 'utf-8'); } catch (_) {}
      if (oldContent === luaContent) {
        console.log(`  ⏸️ 生成内容与 ${existingLabel} 无差异，保持不变`);
        return false;
      }
      console.log(`  ✏️ 生成内容与 ${existingLabel} 有差异，已替换`);
    }
    fs.writeFileSync(luaPath, luaContent);
    console.log(`  ✅ 生成完成 → ${path.relative(__dirname, luaPath).replace(/\\/g, '/')} (${depotCount} depots, ${dlcCount} DLC)`);
    return true;
  };
  // Steam Store API 获取 DLC 和价格（调两次合并）
  const appData = await getAppInfo(appId);
  const storeDlcList = (appData && appData.dlc && Array.isArray(appData.dlc)) ? appData.dlc : [];
  // steam-user 获取 depots 和完整 DLC 列表（调两次合并）
  let depotIds = [];
  let steamListOfDlc = [];
  let depotFetchError = null;
  try {
    const mainInfo = await getProductInfoFromSteam(appIdNum);
    depotIds = mainInfo.depotIds;
    steamListOfDlc = mainInfo.listOfDlc;
  } catch (e) {
    depotFetchError = e.message;
    console.log(`  ⚠️ 获取 depot 失败: ${e.message}`);
  }
  // DLC 列表合并：以 appinfo.extended.listofdlc 为主（包含商店已下架的 DLC），再补充 Store API 返回的 dlc
  const dlcList = [];
  for (const rawId of [...steamListOfDlc, ...storeDlcList]) {
    const id = Number(rawId);
    if (!isNaN(id) && id > 0 && !dlcList.includes(id)) dlcList.push(id);
  }
  if (dlcList.length > 0) {
    console.log(`  📦 DLC 列表 (${dlcList.length}): ${dlcList.join(', ')}`);
  }
  // 获取每个 DLC 的 depots（调两次合并）
  const dlcDepotMap = {};
  for (const dlcId of dlcList) {
    try {
      dlcDepotMap[dlcId] = await getDepotIdsFromSteam(dlcId);
    } catch (e) {
      dlcDepotMap[dlcId] = [];
    }
    await new Promise(r => setTimeout(r, 300));
  }
  // 拿不到 depot 列表时不能当作“无密钥/免费游戏”处理，否则会生成缺少密钥的错误 lua（或误记入付费无密钥列表）
  if (depotFetchError) {
    throw new Error(`无法获取 depot 信息，无法判断密钥: ${depotFetchError}`);
  }
  // 密钥检查
  // 修复：228989/228990 等公共依赖仓、以及 DLC 的子仓库都可能带 key，
  // 但它们不代表主游戏本体有密钥，不能作为生成 lua 的依据。
  const hasMainKey = !!depotKeys[appIdNum];
  const keyedDepots = depotIds.filter(did => depotKeys[did]);
  const baseDepotsWithKey = getBaseDepotsWithKey(depotIds, dlcDepotMap);
  const hasAnyKey = hasMainKey || baseDepotsWithKey.length > 0;
  if (!hasAnyKey && keyedDepots.length > 0) {
    console.log(`  ⚠️ 仅命中公共/DLC 仓库密钥 (${keyedDepots.join(', ')})，不计为主游戏密钥`);
  }
  if (hasMainKey) {
    console.log(`  🔑 主游戏行显示密钥（主游戏 APPID ${appIdNum} 有密钥）`);
  } else if (baseDepotsWithKey.length > 0) {
    console.log(`  ℹ️ 主游戏行不显示密钥（主游戏本身无需密钥），密钥挂在 ${baseDepotsWithKey.length} 个主仓库上`);
  } else {
    console.log(`  ℹ️ 主游戏无可用密钥（免费游戏，或 depotkeys 未收录其主仓库密钥）`);
  }
  const isComingSoon = appData && appData.release_date && appData.release_date.coming_soon === true;
  const free = appData ? (!isComingSoon && (!appData.price_overview || appData.price_overview.final === 0)) : false;
  if (isComingSoon) {
    console.log(`  📅 游戏未发售（coming_soon），不视为免费游戏`);
  }
  if (IS_BATCH_OR_SINGLE) {
    if (!hasAnyKey && !free) {
      console.log(`  🔑 付费游戏无密钥，记录到付费无密钥列表，跳过生成`);
      stats.noKey++;
      if (!paidNoKeyIds.includes(appId)) {
        paidNoKeyIds.push(appId);
      }
      return;
    }
    if (!hasAnyKey && free) {
      console.log(`  🆓 免费游戏无密钥，继续生成`);
      stats.freeGame++;
    }
    const luaContent = generateLuaContent(appId, depotIds, dlcList, dlcDepotMap);
    if (writeLua(luaContent, depotIds.length, dlcList.length)) stats.success++;
    else stats.skipped++;
    if (hasAnyKey) {
      paidNoKeyIds = paidNoKeyIds.filter(id => id !== appId);
    }
    return;
  }
  if (MODE === 'paid_no_key') {
    if (hasAnyKey) {
      console.log(`  🔓 已获得密钥！开始生成`);
      const luaContent = generateLuaContent(appId, depotIds, dlcList, dlcDepotMap);
      if (writeLua(luaContent, depotIds.length, dlcList.length)) stats.success++;
      else stats.skipped++;
      stats.gotKeyNow++;
      console.log(`  🔓 已从付费无密钥列表中移除`);
      paidNoKeyIds = paidNoKeyIds.filter(id => id !== appId);
    } else {
      if (!free) {
        console.log(`  ⏳ 仍然无密钥，保留在列表中`);
        stats.stillNoKey++;
      } else {
        console.log(`  🆓 免费游戏，生成 lua`);
        const luaContent = generateLuaContent(appId, depotIds, dlcList, dlcDepotMap);
        if (writeLua(luaContent, depotIds.length, dlcList.length)) stats.success++;
        else stats.skipped++;
        stats.freeGame++;
        paidNoKeyIds = paidNoKeyIds.filter(id => id !== appId);
      }
    }
    return;
  }
  if (!hasAnyKey && !free) {
    console.log(`  🔑 付费游戏无密钥，跳过`);
    stats.noKey++;
    if (!paidNoKeyIds.includes(appId)) {
      paidNoKeyIds.push(appId);
    }
    return;
  }
  if (!hasAnyKey && free) {
    console.log(`  🆓 免费游戏无密钥，继续生成`);
    stats.freeGame++;
  }
  const luaContent = generateLuaContent(appId, depotIds, dlcList, dlcDepotMap);
  if (writeLua(luaContent, depotIds.length, dlcList.length)) stats.success++;
  else stats.skipped++;
  failedIds = failedIds.filter(id => id !== appId);
}

const sleep = (ms) => new Promise(r => setTimeout(r, ms));
async function main() {
  console.log('========================================');
  console.log('🤖 hhuijk Lua 批量生成脚本 [双次验证版]');
  if (SINGLE_APPID) {
    console.log(`🎯 单个生成模式: AppID ${SINGLE_APPID}`);
    console.log(`♻️ 已存在文件时: ${REPLACE_EXISTING ? '替换（覆盖）' : '默认（跳过）'}`);
  } else if (BATCH_APPIDS) {
    console.log(`📦 批量生成模式: ${allAppIds.length} 个 AppID`);
    console.log(`📦 列表: ${allAppIds.join(', ')}`);
    console.log(`🔄 强制重新生成: ${FORCE_REGEN}`);
  } else {
    console.log(`📋 模式: ${MODE}`);
    console.log(`📋 总AppID数: ${allAppIds.length}`);
    console.log(`📌 起始位置: ${startIndex}`);
    console.log(`📦 批次大小: ${BATCH_SIZE}`);
    console.log(`🔄 强制重新生成: ${FORCE_REGEN}`);
  }
  console.log('📂 lua 目录用量:');
  LUA_DIRS.forEach(dir => {
    const n = countLuaFiles(dir);
    console.log(`   ${path.basename(dir)}: ${n}/${MAX_LUA_PER_DIR}${n >= MAX_LUA_PER_DIR ? ' (已满)' : ''}`);
  });
  console.log('========================================\n');
  if (allAppIds.length === 0) {
    console.log('⚠️ 没有需要处理的 AppID');
    await sendNotification(stats);
    process.exit(0);
  }
  console.log('🔐 正在登录 Steam...');
  try {
    await loginSteam();
  } catch (e) {
    // 匿名登录失败时拿不到 depot 列表，无法判断主游戏/仓库密钥，
    // 继续跑会生成只有 addappid(appId) 的“不需要密钥”错误 lua，或把有密钥的游戏误记为无密钥，所以直接终止。
    console.error('❌ Steam 匿名登录失败:', e.message);
    console.error('❌ 已终止本次生成，避免生成缺少密钥的错误 lua');
    stats.endTime = new Date().toISOString();
    try { fs.writeFileSync(STATS_FILE, JSON.stringify(stats, null, 2)); } catch (_) {}
    await sendNotification(stats);
    try { steamClient.logOff(); } catch (_) {}
    process.exit(1);
  }
  const batch = IS_BATCH_OR_SINGLE ? allAppIds : allAppIds.slice(startIndex, startIndex + BATCH_SIZE);
  for (let i = 0; i < batch.length; i++) {
    const appId = batch[i];
    const globalIndex = IS_BATCH_OR_SINGLE ? i : (startIndex + i);
    console.log(`[${globalIndex + 1}/${allAppIds.length}] AppID: ${appId}`);
    try {
      await processAppId(appId);
    } catch (e) {
      console.log(`  ❌ ${e.message}`);
      stats.failed++;
      if (!IS_BATCH_OR_SINGLE && MODE !== 'failed' && !failedIds.includes(appId)) {
        failedIds.push(appId);
      }
    }
    if (!IS_BATCH_OR_SINGLE) {
      fs.writeFileSync(path.join(__dirname, progressKey + '.txt'), String(globalIndex + 1));
    }
    fs.writeFileSync(PAID_NO_KEY_FILE, paidNoKeyIds.join('\n') + (paidNoKeyIds.length > 0 ? '\n' : ''));
    if (!IS_BATCH_OR_SINGLE) {
      fs.writeFileSync(FAILED_FILE, failedIds.join('\n') + (failedIds.length > 0 ? '\n' : ''));
    }
    await sleep(500);
  }
  stats.endTime = new Date().toISOString();
  fs.writeFileSync(STATS_FILE, JSON.stringify(stats, null, 2));
  console.log('\n========================================');
  console.log('📊 统计:');
  console.log(`  总计: ${stats.total}`);
  console.log(`  成功: ${stats.success}`);
  console.log(`  跳过: ${stats.skipped}`);
  console.log(`  失败: ${stats.failed}`);
  console.log(`  无密钥: ${stats.noKey}`);
  console.log(`  免费游戏: ${stats.freeGame}`);
  if (!IS_BATCH_OR_SINGLE && MODE === 'paid_no_key') {
    console.log(`  已获得密钥并生成: ${stats.gotKeyNow}`);
    console.log(`  仍无密钥: ${stats.stillNoKey}`);
  }
  console.log('========================================');
  if (!IS_BATCH_OR_SINGLE) {
    console.log(`📝 付费无密钥列表: ${paidNoKeyIds.length} 个`);
    console.log(`📝 失败列表: ${failedIds.length} 个`);
  }
  await sendNotification(stats);
  if (!IS_BATCH_OR_SINGLE && startIndex + BATCH_SIZE < allAppIds.length) {
    console.log(`\n⏭️ 还有 ${allAppIds.length - startIndex - BATCH_SIZE} 个待处理`);
  } else {
    console.log('\n🎉 本批次处理完成！');
    if (!IS_BATCH_OR_SINGLE) {
      fs.writeFileSync(path.join(__dirname, progressKey + '.txt'), '0');
    }
  }
  try { steamClient.logOff(); } catch (_) {}
  process.exit(0);
}
main().catch(e => {
  console.error('脚本执行失败:', e);
  try { steamClient.logOff(); } catch (_) {}
  process.exit(1);
});
