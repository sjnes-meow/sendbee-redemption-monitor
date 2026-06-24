/**
 * Feature B-1: 재주문/계약고객사 교환율 모니터링
 * 실행 주기: 1시간마다
 */

import 'dotenv/config';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import mcp from '../lib/mcp-client.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const STATE_FILE        = path.join(__dirname, 'state', 'b1_state.json');
const SLACK_CHANNEL     = process.env.SLACK_CHANNEL || 'C0B7FG7HC57';
const SLACK_WEBHOOK_URL = process.env.SLACK_WEBHOOK_URL;

async function runQuery(query) { return mcp.call('run_query', { sql: query }); }

async function decryptName(encryptedValue) {
  if (!encryptedValue) return null;
  const text = await mcp.call('sb_crypt_member_data', {
    operation: 'decrypt', field: 'name', source_table: 'v_sb_member', value: String(encryptedValue),
  });
  const m = typeof text === 'string' && text.match(/^result:\s*(.+)$/m);
  return m ? m[1].trim() : null;
}

async function sendAttachment({ color, text }) {
  if (process.env.DRY_RUN || process.env.INIT_STATE) { console.log('[SKIP]\n' + text + '\n---'); return; }
  await fetch(SLACK_WEBHOOK_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ attachments: [{ color, text }] }),
  });
}

async function sendSlackAction({ title, description, action_id, value }) {
  if (process.env.DRY_RUN || process.env.INIT_STATE) { return; }
  return mcp.call('send_slack_action_message', { channel: SLACK_CHANNEL, title, description, action_id, value });
}

function readState() {
  try { return JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')) || {}; } catch { return {}; }
}

function writeState(state) {
  if (process.env.DRY_RUN) { console.log('[DRY] state 저장 생략'); return; }
  fs.mkdirSync(path.dirname(STATE_FILE), { recursive: true });
  fs.writeFileSync(STATE_FILE, JSON.stringify(state, null, 2));
}

function cleanOldEntries(state, activeKeys) {
  for (const key of Object.keys(state)) {
    if (!activeKeys.has(key)) delete state[key];
  }
}

function stateKey(userid, orderid)          { return `${userid}:${orderid}`; }
function needsAlert80(state, uid, oid)      { return !state[stateKey(uid, oid)]?.alerted_80; }
function needsAlert90(state, uid, oid)      { return !state[stateKey(uid, oid)]?.alerted_90; }
function needsAlert95(state, uid, oid)      { return !state[stateKey(uid, oid)]?.alerted_95; }

function recordAlert(state, uid, oid, level) {
  const now = new Date().toISOString().slice(0, 16);
  const key = stateKey(uid, oid);
  if (!state[key]) state[key] = { alerted_80: null, alerted_90: null, alerted_95: null };
  if (level >= 95) state[key].alerted_95 = state[key].alerted_95 || now;
  if (level >= 90) state[key].alerted_90 = state[key].alerted_90 || now;
  if (level >= 80) state[key].alerted_80 = state[key].alerted_80 || now;
}

function fmtAmount(n) { return Number(n).toLocaleString('ko-KR') + '원'; }

function fmtExchangePattern(rows) {
  if (!rows || rows.length === 0) return null;
  const parts = rows.map(p => {
    const date = String(p.used_date).slice(0, 10);
    const ft = String(p.first_time).slice(0, 5);
    const lt = String(p.last_time).slice(0, 5);
    const timeRange = ft === lt ? ft : `${ft}~${lt}`;
    return `${date} ${p.branch} ${p.cnt}건 (${timeRange}) | 수신자 ${p.recv_count}명`;
  });
  return `📍 교환: ${parts.join(' / ')}`;
}

function userOrg(row) {
  if (row.corp_verify == 1 && row.corpname) return row.corpname;
  if (row.corp_verify == 2 && row.colName)  return row.colName;
  return null;
}

function userDisplay(row) {
  const org = userOrg(row);
  return org
    ? `${row.userid} (${row.name} / ${org})`
    : `${row.userid} (${row.name} / 일반회원)`;
}

function buildTags(row) {
  const tags = [];
  if (row.is_blocked) tags.push('*차단완료*');
  if (!row.discount)  tags.push('*정가구매*');
  return tags.join(' ');
}

// 쿼리 1: 주문별 핀 교환율 (금액 필터 SQL 단에서 처리)
const SQL_RATES = `
SELECT
    detail.userid,
    detail.orderid,
    COUNT(mms.id) AS total_pins,
    SUM(CASE WHEN mms.status = 2 THEN 1 ELSE 0 END) AS used_pins,
    ROUND(SUM(CASE WHEN mms.status = 2 THEN 1 ELSE 0 END) / COUNT(mms.id) * 100, 1) AS rate,
    MAX(detail.discount) AS discount,
    MAX(amt.order_amount) AS order_amount
FROM v_sb_order_detail detail
JOIN v_sb_order      ord  ON ord.id         = detail.orderid
JOIN v_sb_mmshistory mms  ON mms.purchaseid = detail.id
JOIN (
    SELECT orderid, SUM(orgprice) AS order_amount
    FROM v_sb_order_detail
    WHERE status = 2 AND expiredate >= CURDATE()
    GROUP BY orderid
    HAVING SUM(orgprice) >= 300000
) amt ON amt.orderid = detail.orderid
WHERE detail.status = 2
  AND detail.expiredate >= CURDATE()
  AND ord.mid IS NULL
  AND mms.status IN (1, 2)
GROUP BY detail.userid, detail.orderid
HAVING total_pins > 0 AND rate >= 80
ORDER BY rate DESC
`;

// 쿼리 2: 95%+ 차단검토 대상 주문의 교환 패턴 (날짜×지점 단위)
const SQL_EXCHANGE_PATTERN = (orderIds) => `
SELECT
    d.orderid,
    DATE(mms.useddate)               AS used_date,
    IFNULL(mms.branchNm, '지점미상') AS branch,
    COUNT(*)                          AS cnt,
    MIN(TIME(mms.useddate))           AS first_time,
    MAX(TIME(mms.useddate))           AS last_time,
    COUNT(DISTINCT mms.recvnum)       AS recv_count
FROM v_sb_mmshistory mms
JOIN v_sb_order_detail d ON d.id = mms.purchaseid
WHERE d.orderid IN (${orderIds.join(',')})
  AND mms.status = 2
GROUP BY d.orderid, DATE(mms.useddate), mms.branchNm
ORDER BY d.orderid, cnt DESC
`;

// 쿼리 3: 알림 대상 주문의 상품 상세
const SQL_DETAIL = (orderIds) => `
SELECT
    detail.orderid,
    MAX(detail.mmstitle)                                           AS title,
    REPLACE(REPLACE(MAX(detail.mmscontent), '\n', ' '), '\r', '') AS content,
    MAX(prod.goodsName)                                            AS goods_name
FROM v_sb_order_detail detail
JOIN v_sb_order ord ON ord.id = detail.orderid
LEFT JOIN v_sb_product prod ON prod.id = detail.goodsid
WHERE detail.orderid IN (${orderIds.join(',')})
  AND detail.status = 2
  AND detail.expiredate >= CURDATE()
  AND ord.mid IS NULL
GROUP BY detail.orderid
`;

// 쿼리 3: 유저 정보 (mmshistory 없음)
const SQL_INFO = (userIds) => `
SELECT
    mem.id AS userid,
    MAX(mem.name) AS encrypted_name,
    DATEDIFF(CURDATE(), MAX(mem.date)) AS join_days,
    IFNULL(MAX(all_orders.total_orders), 0) AS order_count,
    MAX(CASE WHEN auth.is_blocked = 'Y' THEN 1 ELSE 0 END) AS is_blocked,
    MAX(mem.corp_verify) AS corp_verify,
    MAX(mem.corpname) AS corpname,
    MAX(mem.colName) AS colName,
    CASE WHEN MAX(spec.in_special_offer) = 1 THEN '관리고객사' ELSE '기존유저' END AS user_type
FROM v_sb_member mem
LEFT JOIN v_sb_authority auth ON auth.user_id = mem.id
LEFT JOIN (
    SELECT da.userid, COUNT(DISTINCT oa.id) AS total_orders
    FROM v_sb_order_detail da
    JOIN v_sb_order oa ON oa.id = da.orderid
    WHERE da.status = 2 AND oa.mid IS NULL
      AND da.userid IN (${userIds.join(',')})
    GROUP BY da.userid
) all_orders ON all_orders.userid = mem.id
LEFT JOIN (
    SELECT d2.userid, 1 AS in_special_offer
    FROM v_sb_order_detail d2
    JOIN v_sb_order o2 ON o2.id = d2.orderid
    JOIN v_sb_special_offer sf ON sf.userid = d2.userid AND sf.goodsid = d2.goodsid AND sf.limit_date >= NOW()
    WHERE d2.status = 2 AND d2.expiredate >= CURDATE() AND o2.mid IS NULL
      AND d2.userid IN (${userIds.join(',')})
    GROUP BY d2.userid
) spec ON spec.userid = mem.id
WHERE mem.id IN (${userIds.join(',')})
GROUP BY mem.id
`;

async function main() {
  console.log(`[B-1] 시작: ${new Date().toISOString()}`);

  const rateRows = await runQuery(SQL_RATES);
  if (!Array.isArray(rateRows)) { console.error('[B-1] MCP 조회 실패 — 재시도 필요'); process.exit(1); }
  if (rateRows.length === 0) { console.log('[B-1] 감지된 주문 없음. 종료.'); return; }
  console.log(`[B-1] 교환율 후보 ${rateRows.length}건`);

  const candidateUserIds = [...new Set(rateRows.map(r => r.userid))];

  const infoRows = await runQuery(SQL_INFO(candidateUserIds));
  if (!Array.isArray(infoRows)) { console.error('[B-1] SQL_INFO 조회 실패 — 재시도 필요'); process.exit(1); }
  const infoMap  = Object.fromEntries(infoRows.map(r => [String(r.userid), r]));
  const amtMap   = Object.fromEntries(rateRows.map(r => [String(r.orderid), Number(r.order_amount)]));

  const rows = rateRows
    .map(r => {
      const info = infoMap[String(r.userid)];
      if (!info) return null;
      const order_amount = amtMap[String(r.orderid)] || 0;
      if (info.join_days <= 30 && info.user_type !== '관리고객사') return null;
      // A 모니터와 겹치는 첫주문 유저 제외 (관리고객사 제외)
      if (info.user_type !== '관리고객사' && Number(info.order_count) === 1 && info.join_days <= 365) return null;
      return { ...r, ...info, order_amount };
    })
    .filter(Boolean);

  if (rows.length === 0) { console.log('[B-1] 필터 후 감지된 주문 없음. 종료.'); return; }
  console.log(`[B-1] 최종 ${rows.length}건 감지`);

  const nameMap = {};
  await Promise.all(candidateUserIds.map(async uid => {
    const enc = infoMap[String(uid)]?.encrypted_name;
    if (enc) nameMap[String(uid)] = await decryptName(enc);
  }));

  const state = readState();
  const activeKeys = new Set(rateRows.map(r => `${r.userid}:${r.orderid}`));
  cleanOldEntries(state, activeKeys);

  const warn80 = [], warn90 = [], warn95 = [];
  let detailMap = {};

  for (const row of rows) {
    const r = { ...row, name: nameMap[String(row.userid)] || '(이름없음)' };
    if (row.rate >= 95 && needsAlert95(state, row.userid, row.orderid))      warn95.push(r);
    else if (row.rate >= 90 && needsAlert90(state, row.userid, row.orderid)) warn90.push(r);
    else if (row.rate >= 80 && needsAlert80(state, row.userid, row.orderid)) warn80.push(r);
  }

  const alertOrderIds = [...warn90, ...warn95].map(r => r.orderid);
  if (alertOrderIds.length > 0) {
    const detailRows = await runQuery(SQL_DETAIL(alertOrderIds));
    detailMap = Object.fromEntries((detailRows || []).map(r => [String(r.orderid), r]));
  }

  let patternMap = {};
  const warn95OrderIds = warn95.map(r => r.orderid);
  if (warn95OrderIds.length > 0) {
    const patternRows = await runQuery(SQL_EXCHANGE_PATTERN(warn95OrderIds));
    if (Array.isArray(patternRows)) {
      for (const row of patternRows) {
        const oid = String(row.orderid);
        if (!patternMap[oid]) patternMap[oid] = [];
        patternMap[oid].push(row);
      }
    }
  }

  // ⚠️ 80~89% — 관리고객사/기존유저 분리
  const mgmt80 = warn80.filter(r => r.user_type === '관리고객사');
  const base80  = warn80.filter(r => r.user_type === '기존유저');

  for (const [group, label] of [[mgmt80, '관리고객사'], [base80, '기존유저']]) {
    if (group.length === 0) continue;
    const lines = group.map(r => {
      const tags = buildTags(r);
      return `• ${userDisplay(r)} | ${fmtAmount(r.order_amount)} | *교환율 ${r.rate}%*${tags ? ` | ${tags}` : ''}`;
    }).join('\n');
    try {
      await sendAttachment({ color: '#FFCC00', text: `*⚠️ [${label} 경고]*\n\n${lines}` });
      for (const r of group) recordAlert(state, r.userid, r.orderid, 80);
    } catch (e) { console.error(`[B-1] ⚠️ ${label} 경고 전송 실패:`, e.message); }
  }
  if (warn80.length > 0) console.log(`[B-1] ⚠️ 경고: ${warn80.length}건`);

  // 🚨 90~94% 건별
  for (const r of warn90) {
    const d = detailMap[String(r.orderid)] || {};
    const typeLabel = r.user_type === '관리고객사' ? '관리고객사' : '기존유저';
    try {
      await sendAttachment({
        color: '#FF6600',
        text: [
          `*🚨 [${typeLabel} 위험] - 교환율 ${r.rate}% (${r.used_pins}/${r.total_pins}건)*`,
          '',
          `유저정보: ${userDisplay(r)}${r.is_blocked ? ' *차단완료*' : ''}`,
          `주문금액: ${fmtAmount(r.order_amount)} | 할인율: ${r.discount}%${!r.discount ? ' *정가구매*' : ''}`,
          `상품: ${d.goods_name || '(상품명 없음)'}`,
          `제목: ${d.title || ''}`,
          `내용: ${d.content || ''}`,
        ].join('\n'),
      });
      recordAlert(state, r.userid, r.orderid, 90);
      console.log(`[B-1] 🚨 위험: 유저 ${r.userid} 주문 ${r.orderid} (${r.rate}%)`);
    } catch (e) { console.error(`[B-1] 🚨 위험 전송 실패 유저 ${r.userid}:`, e.message); }
  }

  // 🔴 95%+ 상세 카드 + 차단 버튼
  for (const r of warn95) {
    const d = detailMap[String(r.orderid)] || {};
    const typeLabel = r.user_type === '관리고객사' ? '관리고객사' : '기존유저';
    const pattern = fmtExchangePattern(patternMap[String(r.orderid)]);
    try {
      await sendAttachment({
        color: '#FF0000',
        text: [
          `*🔴 [${typeLabel} 차단검토] - 교환율 ${r.rate}% (${r.used_pins}/${r.total_pins}건)*`,
          '',
          `유저정보: ${userDisplay(r)}${r.is_blocked ? ' *차단완료*' : ''}`,
          `주문금액: ${fmtAmount(r.order_amount)} | 할인율: ${r.discount}%${!r.discount ? ' *정가구매*' : ''}`,
          `상품: ${d.goods_name || '(상품명 없음)'}`,
          `제목: ${d.title || ''}`,
          `내용: ${d.content || ''}`,
          ...(pattern ? [pattern] : []),
        ].join('\n'),
      });
      await sendSlackAction({
        title:       `🔴 [${typeLabel} 차단검토] - ${userDisplay(r)}`,
        description: `교환율 ${r.rate}% (${r.used_pins}/${r.total_pins}건) — 차단 승인 시 is_blocked=Y 처리`,
        action_id:   'user_auth',
        value:       JSON.stringify({ user_id: r.userid, target: 'is_blocked', value: 'Y' }),
      });
      recordAlert(state, r.userid, r.orderid, 95);
      console.log(`[B-1] 🔴 차단검토: 유저 ${r.userid} 주문 ${r.orderid} (${r.rate}%)`);
    } catch (e) { console.error(`[B-1] 🔴 차단검토 전송 실패 유저 ${r.userid}:`, e.message); }
  }

  writeState(state);
  await mcp.close();
  console.log(`[B-1] 완료 — 경고 ${warn80.length} / 위험 ${warn90.length} / 차단검토 ${warn95.length}`);
}

main().then(() => process.exit(0)).catch(err => { console.error('[B-1] 오류:', err); process.exit(1); });
