/**
 * Feature D: API 업체 주간 교환율 리포트
 * 실행 주기: 매주 월요일 오전 11시
 */

import 'dotenv/config';
import mcp from '../lib/mcp-client.mjs';

const SLACK_WEBHOOK_URL = process.env.SLACK_WEBHOOK_URL;
const WARN_THRESHOLD    = 10;

async function runQuery(query) { return mcp.call('run_query', { sql: query }); }

async function sendAttachments(attachments) {
  await fetch(SLACK_WEBHOOK_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ attachments }),
  });
}

function fmtDate() {
  return new Date().toLocaleDateString('ko-KR', { year: 'numeric', month: '2-digit', day: '2-digit' })
    .replace(/\. /g, '-').replace('.', '');
}

function calcRate(used, total) {
  if (!total) return null;
  return Math.round(used / total * 1000) / 10;
}

const SQL = `
SELECT
  main.mid,
  corp.user_id,
  corp.corp_name,
  main.this_total,
  main.this_used,
  main.last_total,
  main.last_used
FROM (
  SELECT
    ord.mid,
    SUM(CASE WHEN DATE(detail.expiredate) BETWEEN DATE_SUB(CURDATE(), INTERVAL 7 DAY)  AND DATE_SUB(CURDATE(), INTERVAL 1 DAY) THEN 1 ELSE 0 END) AS this_total,
    SUM(CASE WHEN DATE(detail.expiredate) BETWEEN DATE_SUB(CURDATE(), INTERVAL 7 DAY)  AND DATE_SUB(CURDATE(), INTERVAL 1 DAY) AND mms.status = 2 THEN 1 ELSE 0 END) AS this_used,
    SUM(CASE WHEN DATE(detail.expiredate) BETWEEN DATE_SUB(CURDATE(), INTERVAL 14 DAY) AND DATE_SUB(CURDATE(), INTERVAL 8 DAY) THEN 1 ELSE 0 END) AS last_total,
    SUM(CASE WHEN DATE(detail.expiredate) BETWEEN DATE_SUB(CURDATE(), INTERVAL 14 DAY) AND DATE_SUB(CURDATE(), INTERVAL 8 DAY) AND mms.status = 2 THEN 1 ELSE 0 END) AS last_used
  FROM v_sb_order ord
  JOIN v_sb_order_detail detail ON detail.orderid = ord.id
  JOIN v_sb_mmshistory    mms   ON mms.purchaseid = detail.id
  WHERE ord.mid IS NOT NULL
    AND detail.status = 2
    AND DATE(detail.expiredate) BETWEEN DATE_SUB(CURDATE(), INTERVAL 14 DAY) AND DATE_SUB(CURDATE(), INTERVAL 1 DAY)
  GROUP BY ord.mid
  HAVING this_total > 0 OR last_total > 0
) main
LEFT JOIN (
  SELECT mi.mid,
    mi.user_id,
    CASE WHEN mem.corp_verify = 2 AND mem.colName IS NOT NULL AND mem.colName != ''
         THEN mem.colName
         WHEN mem.corpname IS NOT NULL AND mem.corpname != ''
         THEN mem.corpname
         ELSE NULL END AS corp_name
  FROM v_sb_media_info mi
  LEFT JOIN v_sb_member mem ON mem.id = mi.user_id
  WHERE mi.is_active = 'Y'
) corp ON corp.mid = main.mid
ORDER BY main.mid
`;

async function main() {
  console.log(`[D] 시작: ${new Date().toISOString()}`);

  const rows = await runQuery(SQL);
  if (!rows || rows.length === 0) { console.log('[D] 저번주 만료된 핀 없음. 종료.'); return; }

  const lines = rows.map(r => {
    const thisRate  = calcRate(r.this_used, r.this_total);
    const lastRate  = calcRate(r.last_used, r.last_total);
    const corpLabel = r.corp_name ? `${r.mid} (${r.user_id} / ${r.corp_name})` : `${r.mid} (${r.user_id})`;

    let line = `• ${corpLabel}`;
    if (thisRate === null) {
      line += ` | 저번주 만료 핀 없음`;
    } else {
      line += ` | *교환율 ${thisRate}% (${r.this_used}/${r.this_total}건)*`;
    }
    if (lastRate !== null && thisRate !== null) {
      const diff = Math.round((thisRate - lastRate) * 10) / 10;
      const sign = diff >= 0 ? '+' : '';
      const warn = Math.abs(diff) >= WARN_THRESHOLD ? ' ⚠️' : '';
      line += ` | 전주 대비 ${sign}${diff}%p${warn}`;
    } else if (lastRate !== null) {
      line += ` | 전전주 ${lastRate}% (${r.last_used}/${r.last_total}건)`;
    }
    return line;
  });

  await sendAttachments([{
    color:   '#AAAAAA',
    pretext: `*📊 [API 업체 주간 리포트] ${fmtDate()}*`,
    text:    lines.join('\n'),
  }]);

  await mcp.close();
  console.log(`[D] 📊 리포트 발송: ${rows.length}개 업체`);
}

main().then(() => process.exit(0)).catch(err => { console.error('[D] 오류:', err); process.exit(1); });
