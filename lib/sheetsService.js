/**
 * 앤로보틱스 자재출하관리 Google Sheets API v4 고속 미들웨어 서비스
 * - Google Apps Script 콜드스타트 제거: Sheets REST API v4 직접 호출
 * - batchGet / batchUpdate 일괄 처리 + 메모리 캐싱으로 응답 속도 대폭 향상
 * - 기존 Code.gs의 모든 비즈니스 로직(신품/중고 분류, 5단계 매칭, 최상단 2행 삽입,
 *   부품수불대장 행 색상 #FFF9C4/#FFEBEE, 창고 재고 증감, AS Webhook 파싱, 카카오워크 알림) 100% 이식
 */
const { getGoogleAccessToken } = require('./googleAuth');
const {
  uploadTempPhotoToDrive,
  deleteTempDrivePhoto,
  sendKakaoWorkNotification
} = require('./kakaoWork');

const SPREADSHEET_ID = (process.env.SPREADSHEET_ID || '1kpS-jMqOfzA1D5uwjD7xwBE6ktmwtmGGwO0qZcvfrdE').trim();
const SHEETS_API_BASE = `https://sheets.googleapis.com/v4/spreadsheets/${SPREADSHEET_ID}`;

const DEFAULT_MANAGERS = [
  '이준혁', '홍순영', '이성환', '이장곤', '조민규', '신현',
  '정일권', '이호성', '이상규', '임수현', '이재언', '문병권', '유준호'
];

// 인메모리 고속 캐시 (Vercel warm container 및 NAS 상주 서버에서 초고속 응답)
const memCache = {
  sheetIds: null,
  sheetIdsAt: 0,
  meta: null,
  metaAt: 0,
  shipments: null,
  shipmentsAt: 0
};

const SHEET_ID_TTL = 10 * 60 * 1000; // 10분
const META_TTL = 5 * 60 * 1000;      // 5분
const SHIPMENT_TTL = 15 * 1000;      // 15초 (쓰기 시 즉시 무효화)

function invalidateShipmentCache() {
  memCache.shipments = null;
  memCache.shipmentsAt = 0;
}

function invalidateMetaCache() {
  memCache.meta = null;
  memCache.metaAt = 0;
}

// ==========================================
// Google Sheets API v4 저수준 헬퍼
// ==========================================
async function sheetsFetch(path, options = {}) {
  const token = await getGoogleAccessToken();
  const res = await fetch(`${SHEETS_API_BASE}${path}`, {
    ...options,
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
      ...(options.headers || {})
    }
  });
  const text = await res.text();
  let json = {};
  try {
    json = text ? JSON.parse(text) : {};
  } catch (e) {
    json = { raw: text };
  }
  if (!res.ok) {
    const errMsg = (json.error && json.error.message) || res.statusText || 'Sheets API 오류';
    throw new Error(`Google Sheets API 오류 (${res.status}): ${errMsg}`);
  }
  return json;
}

async function getSheetIdMap(force = false) {
  const now = Date.now();
  if (!force && memCache.sheetIds && now - memCache.sheetIdsAt < SHEET_ID_TTL) {
    return memCache.sheetIds;
  }
  const json = await sheetsFetch('?fields=sheets(properties(sheetId,title,gridProperties))');
  const map = {};
  (json.sheets || []).forEach((s) => {
    const p = s.properties;
    map[p.title] = {
      sheetId: p.sheetId,
      title: p.title,
      rowCount: p.gridProperties ? p.gridProperties.rowCount : 1000,
      colCount: p.gridProperties ? p.gridProperties.columnCount : 26
    };
    const norm = p.title.replace(/\s+/g, '').toLowerCase();
    if (!map[norm]) map[norm] = map[p.title];
  });
  memCache.sheetIds = map;
  memCache.sheetIdsAt = now;
  return map;
}

async function batchGetValues(ranges) {
  const query = ranges.map((r) => `ranges=${encodeURIComponent(r)}`).join('&');
  const json = await sheetsFetch(`/values:batchGet?${query}&valueRenderOption=FORMATTED_VALUE`);
  return (json.valueRanges || []).map((vr) => vr.values || []);
}

async function batchUpdateValues(dataEntries) {
  if (!dataEntries || dataEntries.length === 0) return;
  await sheetsFetch('/values:batchUpdate', {
    method: 'POST',
    body: JSON.stringify({
      valueInputOption: 'USER_ENTERED',
      data: dataEntries
    })
  });
}

async function batchUpdateSpreadsheet(requests) {
  if (!requests || requests.length === 0) return;
  await sheetsFetch(':batchUpdate', {
    method: 'POST',
    body: JSON.stringify({ requests })
  });
}

// ==========================================
// 공통 유틸리티 (Code.gs 로직 100% 동일)
// ==========================================
function getFormattedDate(d) {
  if (!d || d === '') {
    // 한국 시간(KST) 기준 오늘 날짜
    const nowKst = new Date(Date.now() + 9 * 60 * 60 * 1000);
    const y = nowKst.getUTCFullYear();
    const m = String(nowKst.getUTCMonth() + 1).padStart(2, '0');
    const day = String(nowKst.getUTCDate()).padStart(2, '0');
    return `${y}. ${m}. ${day}`;
  }
  if (typeof d === 'string' && d.trim() !== '') {
    const str = d.trim();
    const parts = str.split(/[.\-\/]/);
    if (parts.length >= 3 && /^\d{4}$/.test(parts[0].trim())) {
      const y = parts[0].trim();
      const m = String(parseInt(parts[1].trim(), 10) || 1).padStart(2, '0');
      const day = String(parseInt(parts[2].trim(), 10) || 1).padStart(2, '0');
      return `${y}. ${m}. ${day}`;
    }
    return str;
  }
  const dt = new Date(d);
  if (isNaN(dt.getTime())) return getFormattedDate('');
  const y = dt.getFullYear();
  const m = String(dt.getMonth() + 1).padStart(2, '0');
  const day = String(dt.getDate()).padStart(2, '0');
  return `${y}. ${m}. ${day}`;
}

function normalizeCategory(partTypeOrCat, partName, project) {
  const v = String(partTypeOrCat || '').trim().toLowerCase();
  if (v === 'used' || v === '중고') return '중고';
  if (v === 'normal' || v === '신품') return '신품';
  if (/\(중고\)|중고/.test(String(partName || '')) || /\(중고\)|중고/.test(String(project || ''))) {
    return '중고';
  }
  return '신품';
}

function cleanPartNameStr(name) {
  return String(name || '').replace(/\s*\((중고|개인재고|개인제품)\)$/, '').trim();
}

function cleanProjectStr(proj) {
  return String(proj || '').replace(/\s*\/\s*(\(중고\)|중고|사용후 재고 보충|개인재고|개인제품)$/, '').trim();
}

function isMatchPartNames(nameA, nameB, codeA, codeB) {
  const cleanA = String(nameA || '').trim();
  const cleanB = String(nameB || '').trim();
  if (cleanA && cleanB && cleanA === cleanB) return true;

  const cA = String(codeA || '').trim().toLowerCase();
  const cB = String(codeB || '').trim().toLowerCase();
  if (cA && cB && cA === cB) return true;

  const normA = cleanPartNameStr(cleanA).toLowerCase();
  const normB = cleanPartNameStr(cleanB).toLowerCase();
  if (normA && normB && normA === normB) return true;

  if (cA && normB && (normB.includes(cA) || (cA.length >= 4 && normB.replace(/[^a-z0-9]/g, '').includes(cA.replace(/[^a-z0-9]/g, ''))))) return true;
  if (cB && normA && (normA.includes(cB) || (cB.length >= 4 && normA.replace(/[^a-z0-9]/g, '').includes(cB.replace(/[^a-z0-9]/g, ''))))) return true;

  if (normA && normB && normA.length >= 6 && normB.length >= 6) {
    if (normA.includes(normB) || normB.includes(normA)) return true;
  }
  return false;
}

function isMatchProject(projA, projB) {
  const a = String(projA || '').trim().toLowerCase().replace(/[\s\(\)\[\]_-]/g, '');
  const b = String(projB || '').trim().toLowerCase().replace(/[\s\(\)\[\]_-]/g, '');
  if (!a || !b) return false;
  return a.includes(b) || b.includes(a);
}

function hexToRgb(hex) {
  const clean = hex.replace('#', '');
  return {
    red: parseInt(clean.substring(0, 2), 16) / 255,
    green: parseInt(clean.substring(2, 4), 16) / 255,
    blue: parseInt(clean.substring(4, 6), 16) / 255
  };
}

// ==========================================
// 최상단(2행) 고속 일괄 삽입 (insertDimension + copyPaste + values.batchUpdate)
// ==========================================
async function insertRowsAtTop(sheetTitle, rows2D, uids) {
  if (!rows2D || rows2D.length === 0) return;
  const sheetMap = await getSheetIdMap();
  const meta = sheetMap[sheetTitle];
  if (!meta) throw new Error(`시트를 찾을 수 없습니다: ${sheetTitle}`);

  const count = rows2D.length;
  const sheetId = meta.sheetId;

  // 1) 2행 위치(index 1)에 count행 삽입 + 아래로 밀린 기존 2행의 서식 복사 (헤더 주황색 방지)
  await batchUpdateSpreadsheet([
    {
      insertDimension: {
        range: {
          sheetId,
          dimension: 'ROWS',
          startIndex: 1,
          endIndex: 1 + count
        },
        inheritFromBefore: false
      }
    },
    {
      copyPaste: {
        source: {
          sheetId,
          startRowIndex: 1 + count,
          endRowIndex: 2 + count,
          startColumnIndex: 0,
          endColumnIndex: 15
        },
        destination: {
          sheetId,
          startRowIndex: 1,
          endRowIndex: 1 + count,
          startColumnIndex: 0,
          endColumnIndex: 15
        },
        pasteType: 'PASTE_FORMAT'
      }
    }
  ]);

  // 2) 데이터 및 Z열 UID 일괄 기입
  const numCols = rows2D[0].length;
  const endColLetter = String.fromCharCode(64 + numCols); // 예: 9 -> I, 10 -> J
  const updates = [
    {
      range: `'${sheetTitle}'!A2:${endColLetter}${1 + count}`,
      values: rows2D
    }
  ];

  if (uids && uids.length === count) {
    updates.push({
      range: `'${sheetTitle}'!Z2:Z${1 + count}`,
      values: uids.map((u) => [u || ''])
    });
  }

  await batchUpdateValues(updates);
}

// ==========================================
// 데이터 조회 API (단일 batchGet + 인메모리 캐싱)
// ==========================================
async function getMetaCached(force = false) {
  const now = Date.now();
  if (!force && memCache.meta && now - memCache.metaAt < META_TTL) {
    return memCache.meta;
  }

  const [invRows, shipMgrRows, ledgerMgrRows] = await batchGetValues([
    "'재고확인용'!A3:E500",
    "'출하'!B2:B500",
    "'부품수불대장'!B2:B300"
  ]);

  const mgrSet = new Set(DEFAULT_MANAGERS);
  [shipMgrRows, ledgerMgrRows].forEach((rows) => {
    rows.forEach((r) => {
      const name = String(r[0] || '').trim();
      if (name && name !== '전체' && name !== '담당자') mgrSet.add(name);
    });
  });

  const parts = [];
  invRows.forEach((r) => {
    const code = String(r[1] || '').trim();
    const spec = String(r[2] || '').trim();
    const desc = String(r[3] || '').trim();
    const stock = parseFloat(String(r[4] || '0').replace(/,/g, '')) || 0;
    const name = desc || spec;
    if (code || name) {
      parts.push({
        location: String(r[0] || '').trim(),
        code,
        name,
        spec,
        stock
      });
    }
  });

  const result = {
    managers: ['전체', ...Array.from(mgrSet)],
    parts
  };
  memCache.meta = result;
  memCache.metaAt = now;
  return result;
}

async function getAllShipmentsCached(force = false) {
  const now = Date.now();
  if (!force && memCache.shipments && now - memCache.shipmentsAt < SHIPMENT_TTL) {
    return memCache.shipments;
  }

  const [rows] = await batchGetValues(["'출하'!A2:Z1000"]);
  const list = [];

  for (let i = 0; i < rows.length; i++) {
    const r = rows[i] || [];
    const rowManager = String(r[1] || '').trim();
    const rowPartName = String(r[3] || '').trim();
    if (!rowManager && !rowPartName) continue;

    const rawProject = String(r[7] || '').trim();
    const rawCategory = String(r[8] || '').trim();
    const category = normalizeCategory(rawCategory, rowPartName, rawProject);

    list.push({
      shipmentRowIdx: i + 2,
      date: getFormattedDate(r[0]),
      manager: rowManager,
      partNo: String(r[2] || '').trim(),
      partName: cleanPartNameStr(rowPartName),
      status: String(r[4] || '').trim(),
      qty: parseInt(r[5], 10) || 1,
      whQty: r[6] || '',
      project: cleanProjectStr(rawProject),
      category,
      partType: category === '중고' ? 'used' : 'normal',
      sourceRowId: r[25] ? String(r[25]).trim() : ''
    });
  }

  memCache.shipments = list;
  memCache.shipmentsAt = now;
  return list;
}

async function apiGetManagerShipments(managerName, force = false) {
  const all = await getAllShipmentsCached(force);
  const mgr = String(managerName || '전체').trim();
  if (!mgr || mgr === '전체') return all;
  return all.filter((item) => item.manager === mgr);
}

async function apiGetInitialData(selectedManager) {
  const [meta, shipments] = await Promise.all([
    getMetaCached(false),
    apiGetManagerShipments(selectedManager || '전체', false)
  ]);

  return {
    managers: meta.managers,
    parts: meta.parts,
    shipments,
    kakaoConfig: {
      appKey: process.env.KAKAOWORK_APP_KEY ? 'CONFIGURED' : '',
      convId: process.env.KAKAOWORK_CONV_ID || ''
    }
  };
}

// ==========================================
// 재고확인용 시트 현재고 증감 (+/-)
// ==========================================
async function updateInventoryStocksBatch(adjustments) {
  // adjustments: [{ partNo, partName, delta }]
  const valid = (adjustments || []).filter((a) => a && a.delta && a.delta !== 0);
  if (valid.length === 0) return false;

  const [invRows] = await batchGetValues(["'재고확인용'!B3:E500"]);
  const valueUpdates = [];
  const rowStockCache = {};

  for (const adj of valid) {
    const cleanNo = String(adj.partNo || '').trim();
    const cleanName = cleanPartNameStr(adj.partName);

    for (let i = 0; i < invRows.length; i++) {
      const r = invRows[i] || [];
      const rowCode = String(r[0] || '').trim();
      const rowSpec = String(r[1] || '').trim();
      const rowDesc = String(r[2] || '').trim();

      let isMatch = false;
      if (cleanNo && rowCode && rowCode === cleanNo) {
        isMatch = true;
      } else if (cleanName) {
        if (rowDesc && rowDesc === cleanName) isMatch = true;
        else if (rowSpec && rowSpec === cleanName) isMatch = true;
      }

      if (isMatch) {
        const targetRow = i + 3;
        if (rowStockCache[targetRow] === undefined) {
          const curStr = String(r[3] || '').replace(/,/g, '').trim();
          rowStockCache[targetRow] = parseFloat(curStr) || 0;
        }
        rowStockCache[targetRow] = Math.round((rowStockCache[targetRow] + adj.delta) * 100) / 100;
        break;
      }
    }
  }

  Object.keys(rowStockCache).forEach((rowStr) => {
    valueUpdates.push({
      range: `'재고확인용'!E${rowStr}`,
      values: [[rowStockCache[rowStr]]]
    });
  });

  if (valueUpdates.length > 0) {
    await batchUpdateValues(valueUpdates);
    invalidateMetaCache();
    return true;
  }
  return false;
}

// ==========================================
// 부품수불대장 5단계 매칭 + 상태 변경 + 행 색상 (#FFF9C4 / #FFEBEE)
// ==========================================
async function findAndMarkLedgerRowsBatch(itemsWithStatus, todayStr) {
  // itemsWithStatus: [{ payload, newStatus, targetQty }]
  const [ledgerRows] = await batchGetValues(["'부품수불대장'!A2:Z1500"]);
  const sheetMap = await getSheetIdMap();
  const ledgerSheetId = sheetMap['부품수불대장'] ? sheetMap['부품수불대장'].sheetId : null;

  const modifiedRowIndices = new Set();
  const valueUpdates = [];
  const colorRequests = [];
  const resultsPerItem = [];

  for (const entry of itemsWithStatus) {
    const { payload, newStatus, targetQty } = entry;
    const itemRes = { modifiedUids: [], erpVals: [], categories: [] };
    let needed = targetQty;

    const cleanMgr = String(payload.manager || '').trim();
    const cleanPartName = String(payload.partName || '').trim();
    const cleanPartNo = String(payload.partNo || '').trim();
    const cleanDate = String(payload.date || '').trim();
    const payloadCat = normalizeCategory(payload.category || payload.partType, cleanPartName, payload.project);

    const candidateIdSet = new Set();
    if (Array.isArray(payload.sourceRowIds)) {
      payload.sourceRowIds.forEach((id) => {
        if (id !== null && id !== undefined && String(id).trim() !== '') candidateIdSet.add(String(id).trim());
      });
    } else if (payload.sourceRowId) {
      candidateIdSet.add(String(payload.sourceRowId).trim());
    }

    function applyMark(rIdx) {
      const sheetRow = rIdx + 2;
      const r = ledgerRows[rIdx] || [];
      const curCat = normalizeCategory(r[7], r[3], r[6]);
      const curErp = String(r[9] || '');
      const curUid = String(r[25] || '').trim() || String(sheetRow);
      const newProj = payload.project ? String(payload.project).trim() : String(r[6] || '');
      const afterNote = newStatus === '반납' ? '미사용 반납' : String(r[11] || '');

      valueUpdates.push(
        { range: `'부품수불대장'!G${sheetRow}:I${sheetRow}`, values: [[newProj, curCat, newStatus]] },
        { range: `'부품수불대장'!L${sheetRow}:M${sheetRow}`, values: [[afterNote, todayStr]] }
      );

      if (ledgerSheetId !== null) {
        const bgHex = newStatus === '사용' ? '#FFF9C4' : newStatus === '반납' ? '#FFEBEE' : '#FFFFFF';
        colorRequests.push({
          repeatCell: {
            range: {
              sheetId: ledgerSheetId,
              startRowIndex: sheetRow - 1,
              endRowIndex: sheetRow,
              startColumnIndex: 0,
              endColumnIndex: 13
            },
            cell: {
              userEnteredFormat: { backgroundColor: hexToRgb(bgHex) }
            },
            fields: 'userEnteredFormat.backgroundColor'
          }
        });
      }

      modifiedRowIndices.add(rIdx);
      itemRes.modifiedUids.push(curUid);
      itemRes.erpVals.push(curErp);
      itemRes.categories.push(curCat);
      needed--;
    }

    // 1순위: UID 일치
    for (let i = 0; i < ledgerRows.length && needed > 0; i++) {
      if (modifiedRowIndices.has(i)) continue;
      const r = ledgerRows[i] || [];
      const rowUid = String(r[25] || '').trim();
      const rStatus = String(r[8] || '').trim();
      if ((rowUid && candidateIdSet.has(rowUid)) || (!rowUid && candidateIdSet.has(String(i + 2)))) {
        if (String(r[1] || '').trim() === cleanMgr && isMatchPartNames(r[3], cleanPartName, r[2], cleanPartNo) && (rStatus === '출하' || rStatus === '')) {
          applyMark(i);
        }
      }
    }

    // 2순위: 날짜 + 담당자 + 품명 + 분류
    for (let i = 0; i < ledgerRows.length && needed > 0; i++) {
      if (modifiedRowIndices.has(i)) continue;
      const r = ledgerRows[i] || [];
      const rStatus = String(r[8] || '').trim();
      const rDate = getFormattedDate(r[0]);
      const rCat = normalizeCategory(r[7], r[3], r[6]);
      if (
        String(r[1] || '').trim() === cleanMgr &&
        isMatchPartNames(r[3], cleanPartName, r[2], cleanPartNo) &&
        (rStatus === '출하' || rStatus === '') &&
        (!cleanDate || rDate === cleanDate) &&
        rCat === payloadCat
      ) {
        applyMark(i);
      }
    }

    // 3순위: 담당자 + 품명
    for (let i = 0; i < ledgerRows.length && needed > 0; i++) {
      if (modifiedRowIndices.has(i)) continue;
      const r = ledgerRows[i] || [];
      const rStatus = String(r[8] || '').trim();
      if (
        String(r[1] || '').trim() === cleanMgr &&
        isMatchPartNames(r[3], cleanPartName, r[2], cleanPartNo) &&
        (rStatus === '출하' || rStatus === '')
      ) {
        applyMark(i);
      }
    }

    // 4순위: 도서관/프로젝트 + 품명
    const cleanProjTarget = String(payload.project || payload.library || '').trim();
    if (needed > 0 && cleanProjTarget) {
      for (let i = 0; i < ledgerRows.length && needed > 0; i++) {
        if (modifiedRowIndices.has(i)) continue;
        const r = ledgerRows[i] || [];
        const rStatus = String(r[8] || '').trim();
        if (
          isMatchProject(r[6], cleanProjTarget) &&
          isMatchPartNames(r[3], cleanPartName, r[2], cleanPartNo) &&
          (rStatus === '출하' || rStatus === '')
        ) {
          applyMark(i);
        }
      }
    }

    // 5순위: 품명 일치
    for (let i = 0; i < ledgerRows.length && needed > 0; i++) {
      if (modifiedRowIndices.has(i)) continue;
      const r = ledgerRows[i] || [];
      const rStatus = String(r[8] || '').trim();
      if (isMatchPartNames(r[3], cleanPartName, r[2], cleanPartNo) && (rStatus === '출하' || rStatus === '')) {
        applyMark(i);
      }
    }

    resultsPerItem.push(itemRes);
  }

  await Promise.all([
    batchUpdateValues(valueUpdates),
    batchUpdateSpreadsheet(colorRequests)
  ]);

  return resultsPerItem;
}

// ==========================================
// 출하 시트 행 삭제 / 수량 차감 (배치 처리)
// ==========================================
async function deleteMatchingShipmentRowsBatch(itemsWithQty) {
  const [shipRows] = await batchGetValues(["'출하'!A2:Z1000"]);
  const sheetMap = await getSheetIdMap();
  const shipSheetId = sheetMap['출하'] ? sheetMap['출하'].sheetId : null;
  if (shipSheetId === null || shipRows.length === 0) return;

  // 각 행의 남은 수량 추적
  const rowQtyState = shipRows.map((r) => parseInt(r[5], 10) || 1);
  const rowsToDelete = new Set();
  const qtyUpdates = {};

  for (const { payload, targetQty } of itemsWithQty) {
    let remaining = targetQty;
    const cleanMgr = String(payload.manager || '').trim();
    const cleanPartName = String(payload.partName || '').trim();
    const cleanPartNo = String(payload.partNo || '').trim();
    const cleanDate = String(payload.date || '').trim();
    const payloadCat = normalizeCategory(payload.category || payload.partType, cleanPartName, payload.project);

    const sourceIdSet = new Set();
    if (Array.isArray(payload.sourceRowIds)) {
      payload.sourceRowIds.forEach((id) => {
        if (id !== null && id !== undefined && String(id).trim() !== '') sourceIdSet.add(String(id).trim());
      });
    } else if (payload.sourceRowId) {
      sourceIdSet.add(String(payload.sourceRowId).trim());
    }

    function consumeRow(rIdx) {
      const avail = rowQtyState[rIdx];
      if (avail <= remaining) {
        rowsToDelete.add(rIdx);
        rowQtyState[rIdx] = 0;
        remaining -= avail;
      } else {
        rowQtyState[rIdx] = avail - remaining;
        qtyUpdates[rIdx] = rowQtyState[rIdx];
        remaining = 0;
      }
    }

    // 1차 패스
    for (let r = shipRows.length - 1; r >= 0 && remaining > 0; r--) {
      if (rowsToDelete.has(r) || rowQtyState[r] <= 0) continue;
      const row = shipRows[r] || [];
      const rowDate = getFormattedDate(row[0]);
      const rowMgr = String(row[1] || '').trim();
      const rowPartNo = String(row[2] || '').trim();
      const rowPartName = String(row[3] || '').trim();
      const rowCat = normalizeCategory(row[8], rowPartName, row[7]);
      const sourceId = row[25] ? String(row[25]).trim() : '';

      const isMatch =
        (sourceId && sourceIdSet.has(sourceId)) ||
        (rowMgr === cleanMgr && isMatchPartNames(rowPartName, cleanPartName, rowPartNo, cleanPartNo) && (!cleanDate || rowDate === cleanDate) && rowCat === payloadCat);

      if (isMatch) consumeRow(r);
    }

    // 2차 패스 (담당자 + 부품)
    if (remaining > 0 && cleanMgr) {
      for (let r = shipRows.length - 1; r >= 0 && remaining > 0; r--) {
        if (rowsToDelete.has(r) || rowQtyState[r] <= 0) continue;
        const row = shipRows[r] || [];
        if (String(row[1] || '').trim() === cleanMgr && isMatchPartNames(row[3], cleanPartName, row[2], cleanPartNo)) {
          consumeRow(r);
        }
      }
    }

    // 3차 패스 (프로젝트 + 부품)
    const cleanProjTarget = String(payload.project || payload.library || '').trim();
    if (remaining > 0 && cleanProjTarget) {
      for (let r = shipRows.length - 1; r >= 0 && remaining > 0; r--) {
        if (rowsToDelete.has(r) || rowQtyState[r] <= 0) continue;
        const row = shipRows[r] || [];
        if (isMatchProject(row[7], cleanProjTarget) && isMatchPartNames(row[3], cleanPartName, row[2], cleanPartNo)) {
          consumeRow(r);
        }
      }
    }
  }

  // 수량 차감 업데이트 먼저 적용
  const valUpdates = Object.keys(qtyUpdates)
    .filter((rIdx) => !rowsToDelete.has(Number(rIdx)))
    .map((rIdx) => ({
      range: `'출하'!F${Number(rIdx) + 2}`,
      values: [[qtyUpdates[rIdx]]]
    }));
  if (valUpdates.length > 0) {
    await batchUpdateValues(valUpdates);
  }

  // 행 삭제는 반드시 아래쪽(큰 인덱스)부터 역순 실행
  const deleteIndices = Array.from(rowsToDelete).sort((a, b) => b - a);
  if (deleteIndices.length > 0) {
    const deleteReqs = deleteIndices.map((rIdx) => ({
      deleteDimension: {
        range: {
          sheetId: shipSheetId,
          dimension: 'ROWS',
          startIndex: rIdx + 1,
          endIndex: rIdx + 2
        }
      }
    }));
    await batchUpdateSpreadsheet(deleteReqs);
  }

  invalidateShipmentCache();
}

// ==========================================
// 비즈니스 API 엔드포인트 구현
// ==========================================
async function apiProcessUse(payload) {
  const todayStr = getFormattedDate('');
  const processQty = parseInt(payload.qty, 10) || 1;
  let category = normalizeCategory(payload.category || payload.partType, payload.partName, payload.project);
  const cleanPartName = cleanPartNameStr(payload.partName);
  const cleanProject = cleanProjectStr(payload.project);

  const photoPromise = payload.photoBase64
    ? uploadTempPhotoToDrive(payload.photoBase64, `사용_${payload.manager}_${cleanPartName}.jpg`)
    : Promise.resolve(null);

  const [[markResult], photoData] = await Promise.all([
    findAndMarkLedgerRowsBatch([{ payload, newStatus: '사용', targetQty: processQty }], todayStr),
    photoPromise
  ]);

  if (markResult.categories.length > 0) category = markResult.categories[0];
  const uidVal = markResult.modifiedUids[0] || '';

  await Promise.all([
    insertRowsAtTop('사용', [[
      todayStr, payload.manager, payload.partNo || '', cleanPartName, '사용',
      processQty, payload.whQty || '', cleanProject, category
    ]], [uidVal]),
    deleteMatchingShipmentRowsBatch([{ payload, targetQty: processQty }])
  ]);

  const partDisplay = processQty > 1 ? `${cleanPartName} (${processQty}개)` : cleanPartName;
  await sendKakaoWorkNotification('사용', payload.manager, partDisplay, cleanProject, photoData);
  if (photoData) {
    deleteTempDrivePhoto(photoData).catch(() => {});
  }

  const filterMgr = String(payload.activeManager || payload.manager || '전체').trim();
  const shipments = await apiGetManagerShipments(filterMgr, true);

  return {
    success: true,
    message: `${cleanPartName} (${processQty}개) [사용 완료] 처리 및 카카오워크 발송되었습니다.`,
    shipments
  };
}

async function apiProcessReturn(payload) {
  const todayStr = getFormattedDate('');
  const processQty = parseInt(payload.qty, 10) || 1;
  let category = normalizeCategory(payload.category || payload.partType, payload.partName, payload.project);
  const cleanPartName = cleanPartNameStr(payload.partName);
  const cleanProject = cleanProjectStr(payload.project);

  const photoPromise = payload.photoBase64
    ? uploadTempPhotoToDrive(payload.photoBase64, `반납_${payload.manager}_${cleanPartName}.jpg`)
    : Promise.resolve(null);

  const [[markResult], photoData] = await Promise.all([
    findAndMarkLedgerRowsBatch([{ payload, newStatus: '반납', targetQty: processQty }], todayStr),
    photoPromise
  ]);

  if (markResult.categories.length > 0) category = markResult.categories[0];
  const erpVal = markResult.erpVals[0] || '';
  const uidVal = markResult.modifiedUids[0] || '';

  const tasks = [
    insertRowsAtTop('반납', [[
      todayStr, payload.manager, payload.partNo || '', cleanPartName, '반납',
      processQty, payload.whQty || '', cleanProject, category, erpVal
    ]], [uidVal]),
    deleteMatchingShipmentRowsBatch([{ payload, targetQty: processQty }])
  ];

  if (category !== '중고') {
    tasks.push(updateInventoryStocksBatch([{ partNo: payload.partNo, partName: cleanPartName, delta: +processQty }]));
  }

  await Promise.all(tasks);

  const partDisplay = processQty > 1 ? `${cleanPartName} (${processQty}개)` : cleanPartName;
  await sendKakaoWorkNotification('반납', payload.manager, partDisplay, cleanProject, photoData);
  if (photoData) {
    deleteTempDrivePhoto(photoData).catch(() => {});
  }

  const filterMgr = String(payload.activeManager || payload.manager || '전체').trim();
  const [shipments, updatedMeta] = await Promise.all([
    apiGetManagerShipments(filterMgr, true),
    category !== '중고' ? getMetaCached(true) : Promise.resolve(null)
  ]);

  return {
    success: true,
    message: `${cleanPartName} (${processQty}개) [반납] 처리 및 카카오워크 발송되었습니다.`,
    shipments,
    parts: updatedMeta ? updatedMeta.parts : null
  };
}

async function apiProcessBatchAction(payload) {
  const todayStr = getFormattedDate('');
  const actionType = payload.actionType || 'use';
  const actionKor = actionType === 'return' ? '반납' : '사용';
  const manager = String(payload.manager || '').trim();
  const items = payload.items || [];
  const cleanProject = cleanProjectStr(payload.project);

  if (items.length === 0) {
    return { success: false, message: '처리할 부품이 선택되지 않았습니다.' };
  }

  const photoPromise = payload.photoBase64
    ? uploadTempPhotoToDrive(payload.photoBase64, `${actionKor}_${manager}_${Date.now()}.jpg`)
    : Promise.resolve(null);

  const ledgerBatchInput = items.map((item) => {
    const pQty = parseInt(item.qty, 10) || 1;
    return {
      payload: { ...item, manager: manager || item.manager, project: cleanProject },
      newStatus: actionKor,
      targetQty: pQty
    };
  });

  const [markResults, photoData] = await Promise.all([
    findAndMarkLedgerRowsBatch(ledgerBatchInput, todayStr),
    photoPromise
  ]);

  const historyRows = [];
  const historyUids = [];
  const summaryParts = [];
  const stockAdjustments = [];
  let totalProcessedCount = 0;
  const stockRestoreNeeded = actionType === 'return';

  items.forEach((item, idx) => {
    const pQty = parseInt(item.qty, 10) || 1;
    const pName = cleanPartNameStr(item.partName);
    const pNo = String(item.partNo || '').trim();
    const markResult = markResults[idx] || { modifiedUids: [], erpVals: [], categories: [] };
    const pCat = markResult.categories[0] || normalizeCategory(item.category || item.partType, pName, cleanProject);
    const uidVal = markResult.modifiedUids[0] || '';

    if (stockRestoreNeeded && pCat !== '중고') {
      stockAdjustments.push({ partNo: pNo, partName: pName, delta: +pQty });
    }

    if (actionType === 'return') {
      const erpVal = markResult.erpVals[0] || '';
      historyRows.push([todayStr, manager || item.manager, pNo, pName, '반납', pQty, item.whQty || '', cleanProject, pCat, erpVal]);
    } else {
      historyRows.push([todayStr, manager || item.manager, pNo, pName, '사용', pQty, item.whQty || '', cleanProject, pCat]);
    }
    historyUids.push(uidVal);
    summaryParts.push(pQty > 1 ? `${pName} ${pQty}개` : pName);
    totalProcessedCount += pQty;
  });

  const shipDeleteInput = items.map((item) => ({
    payload: { ...item, manager: manager || item.manager, project: cleanProject },
    targetQty: parseInt(item.qty, 10) || 1
  }));

  await Promise.all([
    insertRowsAtTop(actionKor, historyRows, historyUids),
    deleteMatchingShipmentRowsBatch(shipDeleteInput),
    stockAdjustments.length > 0 ? updateInventoryStocksBatch(stockAdjustments) : Promise.resolve()
  ]);

  let partDisplaySummary = summaryParts.join(', ');
  if (summaryParts.length > 3) {
    partDisplaySummary = `${summaryParts.slice(0, 3).join(', ')} 외 ${summaryParts.length - 3}종 (총 ${totalProcessedCount}개)`;
  }

  await sendKakaoWorkNotification(actionKor, manager, partDisplaySummary, cleanProject, photoData);
  if (photoData) {
    deleteTempDrivePhoto(photoData).catch(() => {});
  }

  const filterMgr = String(payload.activeManager || manager || '전체').trim();
  const [shipments, updatedMeta] = await Promise.all([
    apiGetManagerShipments(filterMgr, true),
    stockAdjustments.length > 0 ? getMetaCached(true) : Promise.resolve(null)
  ]);

  return {
    success: true,
    message: `총 ${items.length}개 품목 (${totalProcessedCount}개) [${actionKor} 완료] 처리 및 카카오워크 발송되었습니다.`,
    shipments,
    parts: updatedMeta ? updatedMeta.parts : null
  };
}

async function apiProcessNewShipmentBatch(payload) {
  const todayStr = getFormattedDate('');
  const manager = String(payload.manager || '').trim();
  const rawItems = payload.items || [];

  if (!rawItems.length) {
    return { success: false, message: '출하할 부품이 없습니다.' };
  }

  // 동일 품목 + 동일 사이트 + 동일 분류 수량 합산
  const mergedMap = new Map();
  const items = [];
  for (const ri of rawItems) {
    const mQty = parseInt(ri.qty, 10) || 1;
    const mPartName = cleanPartNameStr(ri.partName);
    const mPartNo = String(ri.partNo || '').trim();
    const mProj = cleanProjectStr(ri.project);
    const mCat = normalizeCategory(ri.category || ri.partType, ri.partName, ri.project);
    const mKey = `${(mPartNo || mPartName).toLowerCase()}__${mPartName.toLowerCase()}__${mProj.toLowerCase()}__${mCat}`;
    if (!mergedMap.has(mKey)) {
      const entry = { partNo: mPartNo, partName: mPartName, project: mProj, category: mCat, whQty: ri.whQty, qty: 0 };
      mergedMap.set(mKey, entry);
      items.push(entry);
    }
    mergedMap.get(mKey).qty += mQty;
  }

  const photoData = payload.photoBase64
    ? await uploadTempPhotoToDrive(payload.photoBase64, `출하_${manager}_${Date.now()}.jpg`)
    : null;

  const ledgerRowsBatch = [];
  const shipRowsBatch = [];
  const batchUids = [];
  const stockAdjustments = [];
  const summaryParts = [];
  const uniqueProjects = [];
  const projectSeen = new Set();

  const baseTs = Date.now();
  let seq = 0;
  let totalCount = 0;

  items.forEach((item) => {
    const qty = parseInt(item.qty, 10) || 1;
    const cleanPartName = item.partName;
    const cleanProject = item.project;
    const category = item.category;
    const isUsedItem = category === '중고';

    if (!isUsedItem) {
      stockAdjustments.push({ partNo: item.partNo, partName: cleanPartName, delta: -qty });
    }

    seq++;
    const uid = `L_${baseTs}_${seq}`;
    batchUids.push(uid);

    ledgerRowsBatch.push([
      todayStr, manager, item.partNo || '', cleanPartName,
      qty, isUsedItem ? '' : (item.whQty !== undefined ? item.whQty : ''), cleanProject, category, '출하'
    ]);
    shipRowsBatch.push([
      todayStr, manager, item.partNo || '', cleanPartName,
      '출하', qty, isUsedItem ? '' : (item.whQty !== undefined ? item.whQty : ''), cleanProject, category
    ]);
    totalCount += qty;

    summaryParts.push(qty > 1 ? `${cleanPartName} (${qty}개)` : cleanPartName);
    if (cleanProject && !projectSeen.has(cleanProject)) {
      projectSeen.add(cleanProject);
      uniqueProjects.push(cleanProject);
    }
  });

  await Promise.all([
    insertRowsAtTop('부품수불대장', ledgerRowsBatch, batchUids),
    insertRowsAtTop('출하', shipRowsBatch, batchUids),
    stockAdjustments.length > 0 ? updateInventoryStocksBatch(stockAdjustments) : Promise.resolve()
  ]);

  invalidateShipmentCache();

  // 카카오워크 통합 1회 발송
  await sendKakaoWorkNotification(
    '출하',
    manager,
    summaryParts.join(', '),
    uniqueProjects.length > 0 ? uniqueProjects.join(', ') : '-',
    photoData
  );
  if (photoData) {
    deleteTempDrivePhoto(photoData).catch(() => {});
  }

  const filterMgr = String(payload.activeManager || manager || '전체').trim();
  const [shipments, updatedMeta] = await Promise.all([
    apiGetManagerShipments(filterMgr, true),
    getMetaCached(stockAdjustments.length > 0)
  ]);

  return {
    success: true,
    message: `총 ${items.length}개 품목 (${totalCount}개) 출하 및 카카오워크 통합 발송이 완료되었습니다.`,
    shipments,
    parts: updatedMeta.parts,
    managers: updatedMeta.managers
  };
}

// ==========================================
// AS 포털 / 알림봇 Webhook 파서 & 처리기
// ==========================================
function parsePartLine(line) {
  const str = String(line || '').trim();
  if (!str) return null;

  const mCode =
    str.match(/^(?:•|-|\*)\s*(.+?)\s*\(([^()]+)\)\s*-\s*(\d+)\s*개?/) ||
    str.match(/^(.+?)\s*\(([^()]+)\)\s*-\s*(\d+)\s*개?/);
  if (mCode) {
    return { partName: mCode[1].trim(), partNo: mCode[2].trim(), qty: parseInt(mCode[3], 10) || 1 };
  }

  const mNoCode =
    str.match(/^(?:•|-|\*)\s*(.+?)\s*-\s*(\d+)\s*개?/) ||
    str.match(/^(.+?)\s*-\s*(\d+)\s*개?/);
  if (mNoCode) {
    return { partName: mNoCode[1].trim(), partNo: '', qty: parseInt(mNoCode[2], 10) || 1 };
  }
  return null;
}

function parseAsNotificationText(text) {
  const result = { receiptNo: '', library: '', model: '', manager: '', symptom: '', resultDesc: '', parts: [] };
  if (!text) return result;
  const lines = String(text).split(/\r?\n/);

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;
    if (line.includes('사용한 부품') || line.includes('부품 사용')) continue;

    let m;
    if ((m = line.match(/(?:▶|-|•)?\s*접수번호\s*[:：]\s*(.+)/))) { result.receiptNo = m[1].trim(); continue; }
    if ((m = line.match(/(?:▶|-|•)?\s*도서관(?:명)?\s*[:：]\s*(.+)/))) { result.library = m[1].trim(); continue; }
    if ((m = line.match(/(?:▶|-|•)?\s*모델(?:명)?\s*[:：]\s*(.+)/))) { result.model = m[1].trim(); continue; }
    if ((m = line.match(/(?:▶|-|•)?\s*(?:처리자|담당자)\s*[:：]\s*(.+)/))) { result.manager = m[1].trim(); continue; }
    if ((m = line.match(/(?:▶|-|•)?\s*증상(?:\s*및\s*원인)?\s*[:：]\s*(.+)/))) { result.symptom = m[1].trim(); continue; }
    if ((m = line.match(/(?:▶|-|•)?\s*결과\s*[:：]\s*(.+)/))) { result.resultDesc = m[1].trim(); continue; }

    const parsedPart = parsePartLine(line);
    if (parsedPart && !line.startsWith('▶') && !line.startsWith('[')) {
      result.parts.push(parsedPart);
    }
  }
  return result;
}

async function apiProcessAsWebhook(input) {
  if (!input) return { success: false, message: '입력 데이터가 비어있습니다.' };

  let parsedData = null;
  if (typeof input === 'object' && input !== null) {
    parsedData = input;
  } else if (typeof input === 'string') {
    const trimmed = input.trim();
    if ((trimmed.startsWith('{') && trimmed.endsWith('}')) || (trimmed.startsWith('[') && trimmed.endsWith(']'))) {
      try { parsedData = JSON.parse(trimmed); } catch (e) { parsedData = null; }
    }
    if (!parsedData) parsedData = parseAsNotificationText(trimmed);
  }

  if (!parsedData) return { success: false, message: 'AS 처리 데이터 분석(파싱)에 실패했습니다.' };

  const manager = String(parsedData.manager || parsedData.처리자 || parsedData.담당자 || '').trim();
  const library = String(parsedData.library || parsedData.도서관명 || parsedData.도서관 || parsedData.site || '').trim();
  const model = String(parsedData.model || parsedData.모델명 || parsedData.모델 || '').trim();
  const symptom = String(parsedData.symptom || parsedData.증상 || parsedData['증상 및 원인'] || parsedData['증상및원인'] || '').trim();
  const resultDesc = String(parsedData.resultDesc || parsedData.result || parsedData.결과 || '').trim();
  const receiptNo = String(parsedData.receiptNo || parsedData.접수번호 || '').trim();

  const rawParts = parsedData.parts || parsedData.items || parsedData.사용한부품 || parsedData.부품목록 || [];
  const items = [];

  if (Array.isArray(rawParts)) {
    rawParts.forEach((rp) => {
      if (typeof rp === 'string') {
        const sub = parsePartLine(rp);
        if (sub) items.push(sub);
      } else if (rp && typeof rp === 'object') {
        items.push({
          partNo: String(rp.partNo || rp.code || rp.부품번호 || rp.부품코드 || '').trim(),
          partName: String(rp.partName || rp.name || rp.품명 || rp.부품명 || '').trim(),
          qty: parseInt(rp.qty || rp.수량 || 1, 10) || 1,
          category: rp.category || rp.분류 || '신품'
        });
      }
    });
  } else if (typeof rawParts === 'string' && rawParts.trim()) {
    rawParts.split(/\r?\n/).forEach((l) => {
      const p = parsePartLine(l);
      if (p) items.push(p);
    });
  }

  if (items.length === 0) {
    return {
      success: true,
      message: '사용한 부품이 없는 AS 처리 건입니다. (사용 처리 불필요)',
      receiptNo,
      library,
      manager,
      partsCount: 0
    };
  }

  const projParts = [];
  if (library) projParts.push(library);
  if (model) projParts.push(model);
  if (symptom) projParts.push(symptom);
  if (resultDesc && (!symptom || symptom !== resultDesc)) projParts.push(resultDesc);
  if (receiptNo) projParts.push(`(접수#${receiptNo})`);

  const projectStr = projParts.join(' / ') || `AS 부품 사용 (${manager || '현장'})`;

  const batchResult = await apiProcessBatchAction({
    actionType: 'use',
    activeManager: '전체',
    manager,
    project: projectStr,
    items
  });

  return {
    success: batchResult.success,
    message: batchResult.message || 'AS 사용 처리가 완료되었습니다.',
    receiptNo,
    library,
    manager,
    processedItems: items,
    details: batchResult
  };
}

module.exports = {
  apiGetInitialData,
  apiGetManagerShipments,
  apiProcessUse,
  apiProcessReturn,
  apiProcessBatchAction,
  apiProcessNewShipmentBatch,
  apiProcessAsWebhook
};
