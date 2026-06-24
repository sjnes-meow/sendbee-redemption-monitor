/**
 * Feature B-2: 관리고객사 주간 만료 리포트
 * 실행 주기: 매주 월요일 오전 10시
 */

import 'dotenv/config';
import mcp from '../lib/mcp-client.mjs';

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

async function sendAttachments(attachments) {
  await fetch(SLACK_WEBHOOK_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ attachments }),
  });
}

function fmtAmount(n)    { return Number(n).toLocaleString('ko-KR') + '원'; }
function fmtDate()       {
  return new Date().toLocaleDateString('ko-KR', { year: 'numeric', month: '2-digit', day: '2-digit' })
    .replace(/\. /g, '-').replace('.', '');
}
function fmtShortDate(v) { return String(v).slice(0, 10); }

// 쿼리 1: 지난 7일 만료된 주문 (userid+goodsid+senddate) — v_sb_special_offer 조인 없음
const SQL_EXPIRED_PAIRS = `
SELECT DISTINCT detail.userid, detail.goodsid, MIN(detail.senddate) AS senddate
FROM v_sb_order_detail detail
JOIN v_sb_order ord ON ord.id = detail.orderid
WHERE detail.status = 2
  AND DATE(detail.expiredate) BETWEEN DATE_SUB(CURDATE(), INTERVAL 7 DAY) AND DATE_SUB(CURDATE(), INTERVAL 1 DAY)
  AND ord.mid IS NULL
  AND detail.userid != 5
GROUP BY detail.userid, detail.goodsid
`;

// 쿼리 2: 특별할인 전체 목록 (별도 조회 후 JS에서 매칭)
const SQL_SF_ALL = `
SELECT userid, goodsid, limit_date FROM v_sb_special_offer WHERE limit_date >= DATE_SUB(CURDATE(), INTERVAL 7 DAY)
`;

// 쿼리 3: 90일 2000만원 이상 대량발송 유저 (만료 유저 풀 안에서만 확인)
const SQL_MAJOR = (expiredUserIds) => `
SELECT d2.userid
FROM v_sb_order_detail d2
JOIN v_sb_order o2 ON o2.id = d2.orderid
WHERE d2.status = 2
  AND o2.mid IS NULL
  AND d2.senddate >= DATE_SUB(CURDATE(), INTERVAL 90 DAY)
  AND d2.userid IN (${expiredUserIds.join(',')})
GROUP BY d2.userid
HAVING SUM(d2.orgprice) >= 20000000
`;

// 쿼리 4: 핀 상세 (후보 유저만, mmshistory 조인)
const SQL_PINS = (userIds) => `
SELECT
    detail.userid,
    detail.goodsid,
    MAX(mem.name) AS encrypted_name,
    MAX(prod.goodsName) AS goods_name,
    MAX(detail.mmstitle) AS title,
    MAX(detail.discount) AS discount,
    COUNT(mms.id) AS total_pins,
    SUM(CASE WHEN mms.status = 2 THEN 1 ELSE 0 END) AS used_pins,
    ROUND(SUM(CASE WHEN mms.status = 2 THEN 1 ELSE 0 END) / COUNT(mms.id) * 100, 1) AS rate,
    MIN(detail.senddate) AS first_senddate,
    MAX(detail.expiredate) AS last_expiredate,
    MAX(mem.corp_verify) AS corp_verify,
    MAX(mem.corpname) AS corpname,
    MAX(mem.colName) AS colName
FROM v_sb_order_detail detail
JOIN v_sb_order ord ON ord.id = detail.orderid
JOIN v_sb_mmshistory mms ON mms.purchaseid = detail.id
LEFT JOIN v_sb_member mem ON mem.id = detail.userid
LEFT JOIN v_sb_product prod ON prod.id = detail.goodsid
WHERE detail.status = 2
  AND DATE(detail.expiredate) BETWEEN DATE_SUB(CURDATE(), INTERVAL 7 DAY) AND DATE_SUB(CURDATE(), INTERVAL 1 DAY)
  AND ord.mid IS NULL
  AND detail.userid IN (${userIds.join(',')})
GROUP BY detail.userid, detail.goodsid
HAVING total_pins > 0
ORDER BY detail.userid, rate DESC
`;

// 쿼리 5: 금액 (orgprice 기준, mms 조인 없음)
const SQL_AMOUNT = (userIds) => `
SELECT userid, goodsid, SUM(orgprice) AS amount
FROM v_sb_order_detail
WHERE status = 2
  AND DATE(expiredate) BETWEEN DATE_SUB(CURDATE(), INTERVAL 7 DAY) AND DATE_SUB(CURDATE(), INTERVAL 1 DAY)
  AND userid IN (${userIds.join(',')})
GROUP BY userid, goodsid
`;

async function main() {
  console.log(`[B-2] 시작: ${new Date().toISOString()}`);

  // 1. 만료 주문 (userid+goodsid+senddate)
  const expiredPairs = await runQuery(SQL_EXPIRED_PAIRS);
  if (!Array.isArray(expiredPairs)) { console.error('[B-2] 만료 주문 조회 실패 — 재시도 필요'); process.exit(1); }
  if (expiredPairs.length === 0) { console.log('[B-2] 만료된 관리고객사 주문 없음. 종료.'); return; }

  const expiredUserIds = [...new Set(expiredPairs.map(r => String(r.userid)))];

  // 2. 특별할인 목록 (JS에서 매칭)
  const sfAll = await runQuery(SQL_SF_ALL);
  if (!Array.isArray(sfAll)) { console.error('[B-2] 특별할인 조회 실패 — 재시도 필요'); process.exit(1); }

  // SF 매칭: userid+goodsid 일치 + senddate <= limit_date
  const sfMap = new Map(); // "userid:goodsid" → limit_date
  for (const sf of sfAll) {
    sfMap.set(`${sf.userid}:${sf.goodsid}`, sf.limit_date);
  }
  const sfMatchedPairs = new Set(
    expiredPairs
      .filter(r => {
        const limit = sfMap.get(`${r.userid}:${r.goodsid}`);
        return limit && new Date(r.senddate) <= new Date(limit);
      })
      .map(r => `${r.userid}:${r.goodsid}`)
  );
  const sfUserIds = new Set([...sfMatchedPairs].map(k => k.split(':')[0]));

  // 3. 대량발송 후보 (만료 유저 중에서만)
  const majorRows = await runQuery(SQL_MAJOR(expiredUserIds));
  if (!Array.isArray(majorRows)) { console.error('[B-2] 대량발송 조회 실패 — 재시도 필요'); process.exit(1); }
  const majorUserIds = new Set(majorRows.map(r => String(r.userid)));

  const allUserIds = [...new Set([...sfUserIds, ...majorUserIds])];
  if (allUserIds.length === 0) { console.log('[B-2] 만료된 관리고객사 주문 없음. 종료.'); return; }
  console.log(`[B-2] 후보 ${allUserIds.length}명 (특별할인 ${sfUserIds.size} / 대량발송 ${majorUserIds.size})`);

  // 4. 핀 상세
  const rawRows = await runQuery(SQL_PINS(allUserIds));
  if (!Array.isArray(rawRows)) { console.error('[B-2] 핀 상세 조회 실패 — 재시도 필요'); process.exit(1); }

  const rows = rawRows
    .filter(r => r && typeof r === 'object' && r.userid != null)
    .map(r => ({
      ...r,
      has_sf:    sfMatchedPairs.has(`${r.userid}:${r.goodsid}`) ? 1 : 0,
      has_major: majorUserIds.has(String(r.userid)) ? 1 : 0,
    }))
    .filter(r => r.has_sf || r.has_major);

  if (rows.length === 0) { console.log('[B-2] 만료된 관리고객사 주문 없음. 종료.'); return; }
  console.log(`[B-2] ${rows.length}건 감지`);

  // 5. 금액
  const amtRows = await runQuery(SQL_AMOUNT(allUserIds));
  const amtMap  = {};
  if (Array.isArray(amtRows)) {
    for (const r of amtRows) {
      if (r && typeof r === 'object') amtMap[`${r.userid}:${r.goodsid}`] = Number(r.amount);
    }
  }
  for (const r of rows) {
    r.amount = amtMap[`${r.userid}:${r.goodsid}`] ?? 0;
  }

  const userIds = [...new Set(rows.map(r => r.userid))];
  const encMap  = Object.fromEntries(rows.map(r => [String(r.userid), r.encrypted_name]));
  const nameMap = {};
  await Promise.all(userIds.map(async uid => {
    const enc = encMap[String(uid)];
    if (enc) nameMap[String(uid)] = await decryptName(enc);
  }));

  // userid별 그룹화
  const byUser = {};
  for (const row of rows) {
    const key = String(row.userid);
    if (!byUser[key]) byUser[key] = { orders: [], has_sf: 0, has_major: 0 };
    byUser[key].orders.push(row);
    if (row.has_sf)    byUser[key].has_sf    = 1;
    if (row.has_major) byUser[key].has_major = 1;
  }

  const sfEntries    = Object.entries(byUser).filter(([, v]) => v.has_sf === 1);
  const majorEntries = Object.entries(byUser).filter(([, v]) => v.has_sf === 0 && v.has_major === 1);

  function buildAttachments(entries, sectionTitle) {
    const atts = [];
    entries.forEach(([uid, { orders }], idx) => {
      const name  = nameMap[uid] || '(이름없음)';
      const first = orders[0];
      const org   = (first.corp_verify == 1 && first.corpname) ? first.corpname
                  : (first.corp_verify == 2 && first.colName)  ? first.colName
                  : null;
      const userDisplay = org ? `${uid} (${name} / ${org})` : `${uid} (${name})`;

      const totalPins = orders.reduce((s, r) => s + Number(r.total_pins), 0);
      const usedPins  = orders.reduce((s, r) => s + Number(r.used_pins),  0);
      const totalRate = totalPins > 0 ? Math.round(usedPins / totalPins * 1000) / 10 : 0;
      const totalAmt  = orders.reduce((s, r) => s + Number(r.amount), 0);

      const detailLines = orders.map(r => {
        const goodsLabel = r.goods_name || r.title || '(상품명 없음)';
        const period     = `${fmtShortDate(r.first_senddate).slice(5)} ~ ${fmtShortDate(r.last_expiredate).slice(5)}`;
        return `• ${period}\n   ${goodsLabel} - 할인율 ${r.discount}% | ${fmtAmount(r.amount)} | 교환율 ${r.rate}% (${r.used_pins}/${r.total_pins}건)`;
      }).join('\n');

      const header = `*${userDisplay} | ${fmtAmount(totalAmt)} | 전체 교환율 ${totalRate}% (${usedPins}/${totalPins}건)*`;

      atts.push({
        color: '#AAAAAA',
        ...(idx === 0 ? { pretext: sectionTitle } : {}),
        text: `${header}\n${detailLines}`,
      });
    });
    return atts;
  }

  const today   = fmtDate();
  const header  = `*📋 [고객사 만료 리포트] ${today}*`;
  const sfAtts    = buildAttachments(sfEntries,    `${header}\n\n*🏷 특별할인 고객사 (${sfEntries.length}명)*`);
  const majorAtts = buildAttachments(majorEntries, `*📦 대량발송 고객사 — 90일 2,000만원 이상 (${majorEntries.length}명)*`);

  if (process.env.DRY_RUN) {
    console.log('[DRY] Slack 전송 생략');
    console.log(`[B-2] 특별할인 ${sfEntries.length}명 / 대량발송 ${majorEntries.length}명`);
    await mcp.close();
    return;
  }

  await sendAttachments([...sfAtts, ...majorAtts]);
  await mcp.close();
  console.log(`[B-2] 리포트 발송: 특별할인 ${sfEntries.length}명 / 대량발송 ${majorEntries.length}명`);
}

main().then(() => process.exit(0)).catch(err => { console.error('[B-2] 오류:', err); process.exit(1); });
